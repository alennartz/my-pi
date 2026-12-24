import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import quotaExtension from "./index.js";
import { getOrCreateSessionTreeStore, registerSessionTreeStore } from "../subagents/scoped-store.js";
import { registerFakeQuotaPackage } from "./test/package-fixture.js";
type Handler = (...args: any[]) => void | Promise<void>;
const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
const day = 86_400_000;

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "quota-attachment-"));
	dirs.push(dir);
	return dir;
}

function model(id: string, provider: string) {
	return { id, name: id, provider, api: "openai-completions", baseUrl: "https://example.test/v1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 } as any;
}

function nativeProvider(id: string) {
	return {
		id, name: "Native provider", baseUrl: "https://example.test/v1",
		auth: { apiKey: { resolve: async () => ({ auth: { apiKey: "secret" } }) } },
		getModels: () => [model("premium", id), model("standard", id)],
		streamSimple: vi.fn(() => "native-result"),
		stream: () => "native-stream",
	} as any;
}

async function setup(origin: "builtin" | "models.json" | "legacy" | "native", snapshots: any[], mapping: Record<string, string[]> = {}, hard = true, extraPolicy: Record<string, unknown> | null = {}, projectTrust?: boolean, options?: { hostImport?: "ts" | "mjs"; unregisteredSource?: boolean }) {
	const dir = tempDir();
	vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network request"); }));
	const id = origin === "builtin" ? "openai" : `test-${origin.replace(".", "-")}`;
	const modelsPath = join(dir, "models.json");
	if (origin === "models.json") {writeFileSync(modelsPath, JSON.stringify({ providers: { [id]: {
		baseUrl: "https://example.test/v1", api: "openai-completions", apiKey: "test-key",
		models: [{ id: "standard", name: "standard", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
	} } }));}
	const runtime = await ModelRuntime.create({ modelsPath: origin === "models.json" ? modelsPath : null, authPath: join(dir, "auth.json"), modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
	const registry = new ModelRegistry(runtime);
	if (origin === "legacy") {registry.registerProvider(id, { baseUrl: "https://example.test/v1", api: "openai-completions", apiKey: "test-key", models: [{ id: "standard", name: "standard", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }] });}
	const native = nativeProvider(id);
	if (origin === "native") {registry.registerProvider(native);}
	const other = nativeProvider("unattached");
	registry.registerProvider(other);
	const original = registry.getProvider(id)!;
	const before = original.getModels().map((m) => m.id);
	expect(before.length).toBeGreaterThan(0);
	registerFakeQuotaPackage(dir, [id]);
	const packageDir = join(dir, "quota-source-package");
	const manifestPath = join(packageDir, "package.json");
	if (options?.unregisteredSource) {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		manifest.pi.quotaProviders["unregistered"] = "./unregistered.mjs";
		writeFileSync(manifestPath, JSON.stringify(manifest));
		writeFileSync(join(packageDir, "unregistered.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(dir, "unregistered-source-loaded"))}, "");
export default { async getUsage() { return { snapshots: [], modelLimitIds: {} }; } };`);
	}
	if (options?.hostImport) {
		const sourceName = `source.${options.hostImport}`;
		const customPath = join(packageDir, "custom.mjs");
		writeFileSync(customPath, "export const available = true;\n");
		vi.stubEnv("JITI_ALIAS", JSON.stringify({ "quota-custom": customPath }));
		writeFileSync(join(packageDir, sourceName), `import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { InMemoryModelsStore, Type as LegacyType } from "@earendil-works/pi-ai";
import { Agent } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { available } from "quota-custom";
if (!getAgentDir() || !InMemoryModelsStore || !LegacyType || !Agent || !Text || !Type || !available) throw new Error("Pi runtime unavailable");
export default { async getUsage() { return {
  snapshots: [{ limitId: "monthly", spend: 12, quota: 100, windowStart: Date.now() - 86400000, windowEnd: Date.now() + 86400000, asOf: Date.now() }],
  modelLimitIds: { standard: ["monthly"] },
}; } };`);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		manifest.pi.quotaProviders[id] = `./${sourceName}`;
		writeFileSync(manifestPath, JSON.stringify(manifest));
	}
	if (projectTrust !== undefined) {
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), readFileSync(join(dir, "settings.json")));
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: [] }));
	}
	if (extraPolicy !== null) {
		writeFileSync(join(dir, "quota-providers.json"), JSON.stringify({ providers: { [id]: { enforceHardCap: hard, lookaheadHours: 0, maxPollSeconds: 3600, ...extraPolicy } } }));
	}
	const cacheDir = join(dir, "cache", "quota-providers", id);
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(join(cacheDir, "usage.json"), JSON.stringify({ writtenAt: Date.now(), snapshots, modelLimitIds: mapping }));
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	const events = new Map<string, Handler>();
	const commands = new Map<string, any>();
	const pi = {
		on: (name: string, handler: Handler) => events.set(name, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerProvider: (...args: any[]) => args.length === 1 ? registry.registerProvider(args[0]) : registry.registerProvider(args[0], args[1]),
		unregisterProvider: (providerId: string) => registry.unregisterProvider(providerId),
	};
	await quotaExtension(pi as any);
	const manager = { getSessionId: () => `session-${dir}` };
	const ctx = { cwd: dir, isProjectTrusted: () => projectTrust ?? true, modelRegistry: registry, sessionManager: manager, hasUI: false, ui: { notify: vi.fn(), setStatus: vi.fn() }, model: model("standard", id) };
	await events.get("session_start")?.({}, ctx);
	cleanups.push(async () => { await events.get("session_shutdown")?.({}, ctx); });
	return { id, registry, runtime, native, other, before, events, commands, ctx, cacheDir, pi };
}

function snapshot(spend: number, limitId?: string) {
	const now = Date.now();
	return { ...(limitId ? { limitId } : undefined), spend, quota: 10, windowStart: now - 5 * day, windowEnd: now + 5 * day, asOf: now - 1000 };
}

function stream(registry: ModelRegistry, provider: string, id = "standard", sessionId?: string) {
	return registry.getProvider(provider)!.streamSimple(model(id, provider), { messages: [] }, { sessionId });
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {await cleanup();}
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe("quota attachments through the provider registry", () => {
	it.each(["builtin", "models.json", "legacy", "native"] as const)("blocks an attached %s provider without losing its models or authentication", async (origin) => {
		const { id, registry, native, other, before } = await setup(origin, [snapshot(10)]);
		const wrapped = registry.getProvider(id)!;
		expect(wrapped.id).toBe(id);
		expect(wrapped.getModels().map((m) => m.id)).toEqual(before);
		expect(wrapped.auth).toBeDefined();
		if (origin === "native") {expect(await wrapped.auth.apiKey!.resolve({} as any)).toEqual({ auth: { apiKey: "secret" } });}
		expect(() => stream(registry, id)).toThrow(/quota/i);
		if (origin === "native") {expect(native.streamSimple).not.toHaveBeenCalled();}
		expect(stream(registry, "unattached")).toBe("native-result");
		expect(other.streamSimple).toHaveBeenCalled();
	});

	it("applies the default policy without a config file", async () => {
		const { id, registry } = await setup("native", [snapshot(6)], {}, true, null);
		expect(() => stream(registry, id)).toThrow(/quota soft cap exceeded/i);
	});

	it("tracks spend and polls with soft enforcement disabled without enabling bypass", async () => {
		const { id, registry, events, ctx, cacheDir, commands } = await setup(
			"native", [snapshot(6)], {}, true,
			{ enforceSoftCap: false, bypassAllowed: false }, undefined, { hostImport: "mjs" },
		);
		ctx.hasUI = true;
		expect(stream(registry, id)).toBe("native-result");
		await events.get("message_end")?.({ message: {
			role: "assistant", provider: id, model: "standard", timestamp: Date.now(), usage: { cost: { total: 1 } },
		} }, ctx);
		await commands.get("quota").handler("", ctx);
		const status = stripVTControlCharacters(ctx.ui.notify.mock.lastCall?.[0]);
		expect(status).toContain("$7/$10");
		expect(status).not.toContain("soft cap");
		expect(status).not.toContain("bypassed");
		expect(stream(registry, id)).toBe("native-result");

		const usagePath = join(cacheDir, "usage.json");
		rmSync(usagePath);
		await events.get("model_select")?.({ model: ctx.model }, ctx);
		await vi.waitFor(() => {
			expect(stripVTControlCharacters(ctx.ui.setStatus.mock.lastCall?.[1] ?? "")).toContain("$12/$100");
		}, { timeout: 10_000 });
		expect(JSON.parse(readFileSync(usagePath, "utf8")).snapshots[0].spend).toBe(12);
		expect(stream(registry, id)).toBe("native-result");
	});

	it("honors an explicit opt-out", async () => {
		const { id, registry } = await setup("native", [snapshot(10)], {}, true, { enabled: false });
		expect(stream(registry, id)).toBe("native-result");
	});

	it("does not execute quota sources for unregistered providers", async () => {
		const { ctx, id, registry } = await setup("native", [snapshot(6)], {}, true, null, undefined, { unregisteredSource: true });
		expect(() => stream(registry, id)).toThrow(/quota soft cap exceeded/i);
		expect(existsSync(join(ctx.cwd, "unregistered-source-loaded"))).toBe(false);
	});

	it("attaches project sources only when the session trusts the project", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const trusted = await setup("native", [snapshot(10)], {}, true, {}, true);
		const untrusted = await setup("native", [snapshot(10)], {}, true, {}, false);
		expect(() => stream(trusted.registry, trusted.id)).toThrow(/quota/i);
		expect(stream(untrusted.registry, untrusted.id)).toBe("native-result");
	});

	it("uses the reloaded soft-cap policy in existing sessions sharing a model runtime", async () => {
		const { id, registry, runtime, events, ctx, pi } = await setup("native", [snapshot(6)]);
		const siblingRegistry = new ModelRegistry(runtime);
		const siblingEvents = new Map<string, Handler>();
		const siblingCommands = new Map<string, any>();
		const siblingCtx = { ...ctx, modelRegistry: siblingRegistry, sessionManager: { getSessionId: () => "sibling" } };
		await quotaExtension({
			...pi,
			on: (name: string, handler: Handler) => siblingEvents.set(name, handler),
			registerCommand: (name: string, command: any) => siblingCommands.set(name, command),
		} as any);
		await siblingEvents.get("session_start")?.({}, siblingCtx);
		cleanups.push(async () => { await siblingEvents.get("session_shutdown")?.({}, siblingCtx); });
		expect(() => stream(siblingRegistry, id, "standard", "sibling")).toThrow(/quota soft cap exceeded/i);

		await events.get("session_shutdown")?.({}, ctx);
		writeFileSync(join(ctx.cwd, "quota-providers.json"), JSON.stringify({ providers: { [id]: { enforceSoftCap: false } } }));
		events.clear();
		await quotaExtension(pi as any);
		await events.get("session_start")?.({}, ctx);
		expect(stream(registry, id)).toBe("native-result");

		await siblingEvents.get("agent_start")?.({}, siblingCtx);
		expect(stream(siblingRegistry, id, "standard", "sibling")).toBe("native-result");
		expect(stream(registry, id)).toBe("native-result");

		await siblingCommands.get("quota").handler("", siblingCtx);
		const status = stripVTControlCharacters(siblingCtx.ui.notify.mock.lastCall?.[0]);
		expect(status).toContain("$6/$10");
		expect(status).not.toContain("soft cap");
	});

	it("removes an attachment when its package is no longer discovered after reload", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { id, registry, events, ctx, pi } = await setup("native", [snapshot(10)]);
		expect(() => stream(registry, id)).toThrow(/quota/i);
		await events.get("session_shutdown")?.({}, ctx);
		writeFileSync(join(ctx.cwd, "settings.json"), JSON.stringify({ packages: [] }));
		events.clear();
		await quotaExtension(pi as any);
		await events.get("session_start")?.({}, ctx);
		expect(stream(registry, id)).toBe("native-result");
	});

	it("warns about a legacy module and uses the discovered source", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { id, registry } = await setup("native", [snapshot(10)], {}, true, { module: "/missing/legacy-source.ts" });
		expect(warn).toHaveBeenCalledWith(expect.stringMatching(/test-native.*module/i));
		expect(() => stream(registry, id)).toThrow(/quota/i);
	});

	it("polls a discovered TypeScript source without a config file", async () => {
		const { events, ctx, cacheDir } = await setup("native", [snapshot(0)], {}, true, null);
		const usagePath = join(cacheDir, "usage.json");
		rmSync(usagePath);
		await events.get("model_select")?.({ model: ctx.model }, ctx);
		await vi.waitFor(() => expect(existsSync(usagePath)).toBe(true), { timeout: 10_000 });
		const usage = JSON.parse(readFileSync(usagePath, "utf8"));
		expect(usage.snapshots[0]).toMatchObject({ limitId: "monthly", spend: 12, quota: 100 });
		expect(usage.modelLimitIds["premium-model"]).toEqual(["monthly", "premium-weekly"]);
	});

	it.each(["ts", "mjs"] as const)("attaches and polls an installed %s source that imports the Pi runtime", async (format) => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { id, registry, events, ctx, cacheDir, commands } = await setup("native", [snapshot(10)], {}, true, {}, undefined, { hostImport: format });
		ctx.hasUI = true;
		await commands.get("quota").handler("", ctx);
		expect(stripVTControlCharacters(ctx.ui.notify.mock.lastCall?.[0])).toContain("$10/$10");
		expect(() => stream(registry, id)).toThrow(/quota/i);

		const usagePath = join(cacheDir, "usage.json");
		rmSync(usagePath);
		await events.get("model_select")?.({ model: ctx.model }, ctx);
		await vi.waitFor(() => expect(existsSync(usagePath)).toBe(true), { timeout: 10_000 });
		const usage = JSON.parse(readFileSync(usagePath, "utf8"));
		expect(usage.snapshots[0]).toMatchObject({ limitId: "monthly", spend: 12, quota: 100 });
		await vi.waitFor(() => expect(stripVTControlCharacters(ctx.ui.setStatus.mock.lastCall?.[1] ?? "")).toContain("$12/$100"));
	});

	it("applies cached global and scoped budgets to the right models", async () => {
		const { id, registry } = await setup("native", [snapshot(0), snapshot(6, "pool")], { premium: ["pool"] });
		expect(stream(registry, id, "standard")).toBe("native-result");
		expect(() => stream(registry, id, "premium")).toThrow(/quota/i);
		const global = await setup("native", [snapshot(6)], { premium: ["pool"] });
		expect(() => stream(global.registry, global.id, "standard")).toThrow(/quota/i);
		expect(() => stream(global.registry, global.id, "premium")).toThrow(/quota/i);
	});

	it("uses cached membership when recording local spend", async () => {
		const { id, registry, events, ctx } = await setup("native", [{ ...snapshot(0), quota: 100 }, snapshot(0, "pool")], { premium: ["pool"] });
		await events.get("message_end")?.({ message: { role: "assistant", provider: id, model: "premium", timestamp: Date.now(), usage: { cost: { total: 6 } } } }, ctx);
		expect(() => stream(registry, id, "premium")).toThrow(/quota/i);
		expect(stream(registry, id, "standard")).toBe("native-result");
	});

	it.each([true, false])("shows a colored pace bar in the footer and /quota with enforceSoftCap %s", async (enforceSoftCap) => {
		const { commands, ctx } = await setup("native", [snapshot(6)], {}, true, { enforceSoftCap });
		ctx.hasUI = true;
		await commands.get("quota").handler("", ctx);
		const [key, footer] = ctx.ui.setStatus.mock.lastCall ?? [];
		expect(key).toBe("quota-providers");
		for (const line of [footer, ctx.ui.notify.mock.lastCall?.[0]]) {
			expect(["\u001b[33m", "\u001b[93m"].some((code) => line.includes(code))).toBe(true);
			expect(line).toMatch(/\[[^\]]*│[^\]]*\]/);
			expect(stripVTControlCharacters(line)).toContain("$6/$10");
			expect(stripVTControlCharacters(line).includes("soft cap")).toBe(enforceSoftCap);
		}
	});

	it("bypasses soft limits but not enforced hard limits", async () => {
		const soft = await setup("native", [snapshot(6)]);
		await soft.commands.get("quota").handler("bypass on", soft.ctx);
		const child = { getSessionId: () => `${soft.ctx.sessionManager.getSessionId()}-child` };
		registerSessionTreeStore(child, getOrCreateSessionTreeStore(soft.ctx.sessionManager));
		const childCtx = { ...soft.ctx, sessionManager: child };
		await soft.events.get("agent_start")?.({}, childCtx);
		expect(stream(soft.registry, soft.id, "standard", child.getSessionId())).toBe("native-result");
		const other = { getSessionId: () => `${soft.ctx.sessionManager.getSessionId()}-other` };
		const otherCtx = { ...soft.ctx, sessionManager: other };
		await soft.events.get("session_start")?.({}, otherCtx);
		expect(() => stream(soft.registry, soft.id, "standard", other.getSessionId())).toThrow(/quota/i);
		await soft.events.get("session_shutdown")?.({}, childCtx);
		await soft.events.get("session_shutdown")?.({}, otherCtx);
		const hard = await setup("native", [snapshot(10)]);
		await hard.commands.get("quota").handler("bypass on", hard.ctx);
		expect(() => stream(hard.registry, hard.id, "standard", hard.ctx.sessionManager.getSessionId())).toThrow(/quota/i);
		const advisory = await setup("native", [snapshot(10)], {}, false);
		expect(stream(advisory.registry, advisory.id)).toBe("native-result");
	});
});
