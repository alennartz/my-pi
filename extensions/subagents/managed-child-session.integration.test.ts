import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, createEventBus, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionRuntimeFactory } from "@earendil-works/pi-coding-agent";
import { discoverProvider } from "@pimote/sdk/subagents";
import type { SubagentPresentationProvider, SubagentTurnStartSource, SubagentTurnSource } from "@pimote/sdk/subagents";
import { childAgentPath, formatAgentPath } from './agent-path.js';
import type { AgentPath } from './agent-path.js';
import { createManagedChildSession } from './managed-child-session.js';
import type { ChildSessionConfig } from './managed-child-session.js';
import { BoardDirectory } from "./team-board.js";
import type { BoardPort } from "./team-board.js";
import { SubagentControlPort } from "./control-port.js";
import { RunningToolProgress } from "./tool-progress.js";
import type { OwnedSubagentProvider } from "./provider.js";
import { createSubagentsExtension } from "./scoped-extension.js";

const registry = {
	waitForLiveNode: async () => false,
	subscribe: () => () => undefined,
} as ChildSessionConfig["scope"]["registry"];

let tmpRoot: string | undefined;

afterEach(() => {
	vi.unstubAllEnvs();
	if (tmpRoot) {fs.rmSync(tmpRoot, { recursive: true, force: true });}
	tmpRoot = undefined;
});

function childConfig(sessionFile: string, sessionDir: string, agentPath: AgentPath): ChildSessionConfig {
	return {
		path: agentPath,
		target: { kind: "resume", sessionFile, sessionDir },
		scope: {
			kind: "child",
			registry,
			path: agentPath,
			identity: {
				id: "legacy-worker",
				task: "resume the prior task",
			},
			uplink: { subscribe: () => () => undefined } as unknown as BoardPort,
			services: { boards: new BoardDirectory(), control: new SubagentControlPort(), toolProgress: new RunningToolProgress(), trackRestore: () => undefined, publishTurnStart: async () => undefined, publishTurnEnd: async () => undefined },
		},
		toolPolicy: { allowedTools: undefined, excludeTools: ["ask_user"] },
		skillPaths: [],
		appendSystemPrompt: [],
	};
}

describe("ManagedChildSession lifecycle and legacy compatibility", () => {
	it("opens an existing persisted JSONL directly without migrating its identity or cwd", async () => {
		tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-legacy-session-"));
		const cwd = path.join(tmpRoot, "legacy-project");
		const sessionDir = path.join(tmpRoot, "parent.subagents", "sessions");
		const agentDir = path.join(tmpRoot, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

		// RPC children wrote ordinary pi JSONL session files. Seed one through the
		// real SDK, then require the managed SDK path to reopen that exact file.
		const legacy = SessionManager.create(cwd, sessionDir, { id: "11111111-1111-4111-8111-111111111111" });
		legacy.appendSessionInfo("old-rpc-child-name");
		// Materialize the ordinary JSONL file. Pi intentionally defers flushing a
		// session that has no assistant message yet; a real RPC child always emits
		// at least one assistant turn before its persisted session is reopened.
		legacy.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "legacy child" }],
			api: "openai-completions",
			provider: "legacy-provider",
			model: "legacy-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sessionFile = legacy.getSessionFile()!;
		const agentPath = childAgentPath(["legacy/project"], "legacy-worker");
		const sessionId = legacy.getSessionId();
		const originalHeader = legacy.getHeader();

		const child = await createManagedChildSession(
			childConfig(sessionFile, sessionDir, agentPath),
			{ agentDir },
			{
				onEvent: () => {},
				onSessionChanged: () => {},
				onShutdownRequested: () => {},
			},
		);

		try {
			expect(child.sessionFile).toBe(sessionFile);
			expect(child.sessionId).toBe(sessionId);
			expect(child.session.sessionManager.getCwd()).toBe(cwd);
			const extensionContext = child.session.extensionRunner.createContext();
			expect(extensionContext.mode).toBe("print");
			expect(extensionContext.hasUI).toBe(false);
			expect(typeof extensionContext.ui.notify).toBe("function");
			expect(() => extensionContext.ui.notify("no UI", "info")).not.toThrow();
			expect(child.session.sessionManager.getHeader()).toEqual(originalHeader);
			expect(child.session.sessionManager.getSessionName()).toBe(formatAgentPath(agentPath));
		} finally {
			await child.dispose();
		}
	});

	it("binds the scoped subagents lifecycle before a resumed turn can use its tools", async () => {
		tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-startup-race-"));
		const cwd = path.join(tmpRoot, "project");
		const sessionDir = path.join(tmpRoot, "sessions");
		const agentDir = path.join(tmpRoot, "agent");
		fs.mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		fs.writeFileSync(
			path.join(cwd, ".pi", "extensions", "resume.ts"),
			"export default function (pi) { pi.on(\"session_start\", async () => { pi.sendMessage({ customType: \"session-resumed\", content: \"[session resumed]\", display: false }, { triggerTurn: true }); }); }",
		);

		const source = SessionManager.create(cwd, sessionDir);
		source.appendMessage({
			role: "user",
			content: [{ type: "text", text: "resume this work" }],
			timestamp: Date.now(),
		} as any);
		source.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "still working" }],
			api: "openai-completions",
			provider: "legacy-provider",
			model: "legacy-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		} as any);

		const diagnostics: string[] = [];
		let settled!: () => void;
		const settledRun = new Promise<void>((resolve) => { settled = resolve; });
		const child = await createManagedChildSession(
			childConfig(source.getSessionFile()!, sessionDir, ["resumed"]),
			{ agentDir },
			{
				onEvent: (event) => {
					if (event.type === "agent_settled") {settled();}
				},
				onDiagnostic: (message) => diagnostics.push(message),
				onSessionChanged: () => {},
				onShutdownRequested: () => {},
			},
		);
		try {
			await Promise.race([
				settledRun,
				new Promise<void>((resolve) => {
					setTimeout(resolve, 500);
				}),
			]);
			expect(diagnostics).not.toEqual(expect.arrayContaining([expect.stringMatching(/session has not started/i)]));
		} finally {
			await child.dispose();
		}
	});
});

type TurnSource = SubagentTurnSource;
type TurnStartSource = SubagentTurnStartSource;

const mockProviderPath = fileURLToPath(new URL("../mock-provider/index.ts", import.meta.url));

function makeWorkspace() {
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-turns-"));
	const cwd = path.join(tmpRoot, "project");
	const agentDir = path.join(tmpRoot, "agent");
	const sessionDir = path.join(tmpRoot, "sessions");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
		extensions: [mockProviderPath],
		defaultProvider: "mock",
		defaultModel: "mock",
	}));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	return { cwd, agentDir, sessionDir };
}

async function openRoot(
	workspace: ReturnType<typeof makeWorkspace>,
	options: { sessionFile?: string; onProvider?: (provider: SubagentPresentationProvider) => void } = {},
) {
	const eventBus = createEventBus();
	const createRuntime: CreateAgentSessionRuntimeFactory = async (options) => {
		const services = await createAgentSessionServices({
			cwd: options.cwd,
			agentDir: options.agentDir,
			settingsManager: SettingsManager.create(options.cwd, options.agentDir),
			resourceLoaderOptions: {
				eventBus,
				extensionFactories: [{ name: "subagents", factory: createSubagentsExtension({ kind: "root" }) }],
			},
		});
		const result = await createAgentSessionFromServices({
			services,
			model: services.modelRuntime.getModel("mock", "mock"),
			sessionManager: options.sessionManager,
			sessionStartEvent: options.sessionStartEvent,
		});
		return { ...result, services, diagnostics: services.diagnostics };
	};
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: workspace.cwd,
		agentDir: workspace.agentDir,
		sessionManager: options.sessionFile
			? SessionManager.open(options.sessionFile, workspace.sessionDir)
			: SessionManager.create(workspace.cwd, workspace.sessionDir),
		sessionStartEvent: { type: "session_start", reason: options.sessionFile ? "resume" : "startup" },
	});
	const discovery = discoverProvider(eventBus);
	const providerReady = new Promise<SubagentPresentationProvider>((resolve) => {
		discovery.subscribe((provider) => {
			if (!provider) {return;}
			options.onProvider?.(provider);
			resolve(provider);
		});
	});
	await runtime.session.bindExtensions({ mode: "print" });
	const provider = await providerReady;
	discovery.close();
	return { runtime, provider };
}

function persistedEntries(source: TurnSource) {
	if (!source.sessionFile) {throw new Error("Child turn has no session file");}
	return fs.readFileSync(source.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

function persistedAssistant(source: TurnSource, entries = persistedEntries(source)) {
	expect(entries[0]).toMatchObject({ type: "session", id: source.sessionId });
	const entry = entries.find((candidate) => candidate.id === source.messageEntryId);
	expect(entry).toMatchObject({ type: "message", message: { role: "assistant" } });
	return entry;
}

function expectPersistedToolTurn(source: TurnSource, entries: ReturnType<typeof persistedEntries>) {
	const assistant = persistedAssistant(source, entries);
	const calls = assistant.message.content.filter((block: { type: string }) => block.type === "toolCall");
	const callIds = calls.map((call: { id: string }) => call.id);
	const results = entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult" && callIds.includes(entry.message.toolCallId));
	const last = entries.at(-1);
	expect(calls).toHaveLength(2);
	expect(new Set(results.map((entry) => entry.message.toolCallId))).toEqual(new Set(callIds));
	expect(source.turnEndEntryId).not.toBe(source.messageEntryId);
	expect(last).toMatchObject({ id: source.turnEndEntryId, type: "message", message: { role: "toolResult" } });
	expect(callIds).toContain(last.message.toolCallId);
}

function spawnScript(id: string, task: string, cwd?: string): string {
	return `mock:\ntool subagent ${JSON.stringify({ agents: [{ id, task, cwd: cwd || undefined }] })}\nnext\ntext "done"`;
}

function samePath(source: Pick<TurnStartSource, "childPath">, expected: string[]): boolean {
	return JSON.stringify(source.childPath) === JSON.stringify(expected);
}

it("loads host inline extensions for new and restored descendants", async () => {
	const workspace = makeWorkspace();
	const nestedCwd = path.join(workspace.cwd, "nested");
	fs.mkdirSync(nestedCwd);
	fs.writeFileSync(path.join(nestedCwd, "AGENTS.md"), "---\nkind: persona\nname: scoped-scout\ntools: read\n---\nInspect the workspace.");
	const starts: { path: AgentPath; cwd: string; actualCwd: string; reason: string; tools: string[] }[] = [];
	const install = (provider: SubagentPresentationProvider) => {
		const host = provider as SubagentPresentationProvider & Pick<OwnedSubagentProvider, "setChildExtensionFactory">;
		host.setChildExtensionFactory(({ cwd, path }) => [
			{ name: "host-fixture", factory: (pi) => {
				pi.registerTool({
					name: "host_probe", label: "Host probe", description: "Confirm the host extension is loaded.",
					exposure: "direct", parameters: Type.Object({}),
					async execute() { return { content: [{ type: "text", text: "loaded" }], details: undefined }; },
				});
				pi.on("session_start", (event, ctx) => {
					starts.push({ path, cwd, actualCwd: ctx.cwd, reason: event.reason, tools: pi.getAllTools().map(({ name }) => name) });
				});
			} },
		]);
	};
	const expected = (reason: string) => [
		expect.objectContaining({ path: ["worker"], cwd: workspace.cwd, actualCwd: workspace.cwd, reason,
			tools: expect.arrayContaining(["host_probe"]) }),
		expect.objectContaining({ path: ["worker", "scout"], cwd: nestedCwd, actualCwd: nestedCwd, reason,
			tools: expect.arrayContaining(["board_read"]) }),
	];

	const { runtime, provider } = await openRoot(workspace, { onProvider: install });
	let rootFile: string;
	try {
		await runtime.session.prompt(spawnScript("worker", spawnScript("scout", 'mock:\ntext "finished"', nestedCwd)));
		await vi.waitFor(() => {
			expect(provider.snapshot().nodes.filter((node) => node.state === "idle")).toHaveLength(2);
			expect(starts).toEqual(expect.arrayContaining(expected("startup")));
		}, { timeout: 10_000 });
		expect(starts.some((start) => start.path.length === 0)).toBe(false);
		rootFile = runtime.session.sessionFile!;
	} finally {
		await runtime.dispose();
	}

	const reopened = await openRoot(workspace, { sessionFile: rootFile, onProvider: install });
	try {
		await vi.waitFor(() => expect(starts).toEqual(expect.arrayContaining(expected("resume"))), { timeout: 10_000 });
		const restricted = starts.filter((start) => start.path.length === 2);
		expect(restricted.map(({ reason }) => reason)).toEqual(["startup", "resume"]);
		for (const { tools } of restricted) {expect(tools).not.toContain("host_probe");}
	} finally {
		await reopened.runtime.dispose();
	}
}, 30_000);

describe("managed child turn delivery", () => {
	it("awaits an unwatched nested child's start before its first edit and reports its runtime identity", async () => {
		const workspace = makeWorkspace();
		const childCwd = path.join(workspace.cwd, "child-workspace");
		const childExtensions = path.join(childCwd, ".pi", "extensions");
		fs.mkdirSync(childExtensions, { recursive: true });
		fs.writeFileSync(path.join(childExtensions, "request-marker.ts"), `
			import { writeFileSync } from "node:fs";
			import { join } from "node:path";
			export default function (pi) {
				pi.on("before_provider_request", (_event, ctx) => { writeFileSync(join(ctx.cwd, "request-started"), "yes"); });
			}
		`);
		const { runtime, provider } = await openRoot(workspace);
		const starts: TurnStartSource[] = [];
		const ends: TurnSource[] = [];
		const contentsAtEnd: (string | undefined)[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		try {
			provider.subscribeTurnStart!(async (source) => {
				if (!samePath(source, ["worker", "scout"])) {return;}
				starts.push(source);
				await gate;
			});
			provider.subscribeTurnEnd!(async (source) => {
				if (!samePath(source, ["worker", "scout"])) {return;}
				ends.push(source);
				const file = path.join(childCwd, "first.txt");
				contentsAtEnd.push(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);
			});
			const task = `mock:\ntool write ${JSON.stringify({ path: "first.txt", content: "edited" })}\nnext\ntext "finished"`;
			const running = runtime.session.prompt(spawnScript("worker", spawnScript("scout", task, childCwd)));
			void running.catch(() => undefined);
			await vi.waitFor(() => expect(starts.length).toBeGreaterThan(0), { timeout: 15_000 });
			const start = starts[0];
			expect(start).toMatchObject({ cwd: childCwd, childPath: ["worker", "scout"] });
			expect(start.sessionId).toBeTruthy();
			expect(start.sessionFile).toBeTruthy();
			for (let i = 0; i < 5; i++) {await new Promise<void>((resolve) => { setImmediate(resolve); });}
			expect(fs.existsSync(path.join(childCwd, "request-started"))).toBe(false);
			expect(fs.existsSync(path.join(childCwd, "first.txt"))).toBe(false);

			release();
			await vi.waitFor(() => expect(ends.length).toBeGreaterThan(0), { timeout: 15_000 });
			expect(fs.readFileSync(path.join(childCwd, "request-started"), "utf8")).toBe("yes");
			expect(contentsAtEnd[0]).toBe("edited");
			expect(ends[0]).toMatchObject({ sessionId: start.sessionId, sessionFile: start.sessionFile, cwd: childCwd, childPath: start.childPath });
			const entry = persistedAssistant(ends[0]);
			expect(entry.message.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "write" }));
			await running;
		} finally {
			release();
			await runtime.dispose();
		}
	}, 30_000);

	it("awaits unwatched nested turns and delivers persisted tool results while held", async () => {
		const workspace = makeWorkspace();
		const { runtime, provider } = await openRoot(workspace);
		const turns: TurnSource[] = [];
		const entriesAtEnd: ReturnType<typeof persistedEntries>[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		try {
			provider.subscribeTurnEnd!(async (source) => {
				if (!samePath(source, ["worker", "scout"])) {return;}
				turns.push(source);
				entriesAtEnd.push(persistedEntries(source));
				if (turns.length === 1) {await gate;}
			});
			const scoutTask = [
				"mock:",
				`tool write ${JSON.stringify({ path: "first.txt", content: "first" })}`,
				`tool write ${JSON.stringify({ path: "first-extra.txt", content: "first extra" })}`,
				"next",
				`tool write ${JSON.stringify({ path: "second.txt", content: "second" })}`,
				`tool write ${JSON.stringify({ path: "second-extra.txt", content: "second extra" })}`,
				"next",
				'text "finished"',
			].join("\n");
			const running = runtime.session.prompt(spawnScript("worker", spawnScript("scout", scoutTask)));
			void running.catch(() => undefined);
			await vi.waitFor(() => expect(turns.length).toBeGreaterThan(0), { timeout: 15_000 });
			const first = turns[0];
			expectPersistedToolTurn(first, entriesAtEnd[0]);
			expect(fs.readFileSync(path.join(workspace.cwd, "first.txt"), "utf8")).toBe("first");
			for (let i = 0; i < 5; i++) {await new Promise<void>((resolve) => { setImmediate(resolve); });}
			expect(fs.existsSync(path.join(workspace.cwd, "second.txt"))).toBe(false);
			await vi.waitFor(() => expect(provider.snapshot().nodes.some((node) => samePath({ childPath: node.path }, ["worker", "scout"]))).toBe(true), { timeout: 15_000 });
			const node = provider.snapshot().nodes.find((candidate) => samePath({ childPath: candidate.path }, ["worker", "scout"]))!;
			await provider.setHold({ path: node.path, incarnation: node.incarnation, held: true });

			release();
			await vi.waitFor(() => expect(turns.length).toBeGreaterThan(1), { timeout: 15_000 });
			expect(fs.readFileSync(path.join(workspace.cwd, "second.txt"), "utf8")).toBe("second");
			expect(provider.snapshot().nodes.find((candidate) => samePath({ childPath: candidate.path }, ["worker", "scout"]))?.held).toBe(true);
			expect(turns[1].messageEntryId).not.toBe(first.messageEntryId);
			expectPersistedToolTurn(turns[1], entriesAtEnd[1]);
			await running;
		} finally {
			release();
			await runtime.dispose();
		}
	}, 30_000);

	it("continues child work after listener failures and unsubscribe", async () => {
		const workspace = makeWorkspace();
		const { runtime, provider } = await openRoot(workspace);
		const starts: TurnStartSource[] = [];
		const ends: TurnSource[] = [];
		try {
			const unsubscribeStart = provider.subscribeTurnStart!(async (source) => { starts.push(source); });
			const unsubscribeStartFailure = provider.subscribeTurnStart!(async () => { throw new Error("start failed"); });
			const unsubscribeEndFailure = provider.subscribeTurnEnd!(async () => { throw new Error("end failed"); });
			provider.subscribeTurnEnd!(async (source) => { ends.push(source); });
			const firstTask = `mock:\ntool write ${JSON.stringify({ path: "first.txt", content: "first" })}\nnext\ntext "done"`;
			await runtime.session.prompt(spawnScript("first", firstTask));
			await vi.waitFor(() => expect(ends.some((source) => samePath(source, ["first"])) && fs.existsSync(path.join(workspace.cwd, "first.txt"))).toBe(true), { timeout: 15_000 });
			expect(starts.some((source) => samePath(source, ["first"]))).toBe(true);
			const first = ends.find((source) => samePath(source, ["first"]))!;
			persistedAssistant(first);
			unsubscribeStart();
			unsubscribeStartFailure();
			unsubscribeEndFailure();

			const secondTask = `mock:\ntool write ${JSON.stringify({ path: "second.txt", content: "second" })}\nnext\ntext "done"`;
			await runtime.session.prompt(spawnScript("second", secondTask));
			await vi.waitFor(() => expect(ends.some((source) => samePath(source, ["second"])) && fs.existsSync(path.join(workspace.cwd, "second.txt"))).toBe(true), { timeout: 15_000 });
			expect(starts.some((source) => samePath(source, ["second"]))).toBe(false);
			expect(fs.readFileSync(path.join(workspace.cwd, "second.txt"), "utf8")).toBe("second");
		} finally {
			await runtime.dispose();
		}
	}, 30_000);

	it("delivers held child turns and continues after resurrection without a view", async () => {
		const workspace = makeWorkspace();
		const { runtime, provider } = await openRoot(workspace);
		const turns: TurnSource[] = [];
		const starts: TurnStartSource[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		try {
			provider.subscribeTurnStart!(async (source) => { starts.push(source); });
			provider.subscribeTurnEnd!(async (source) => {
				turns.push(source);
				if (samePath(source, ["worker"]) && turns.filter((turn) => samePath(turn, ["worker"])).length === 1) {await gate;}
			});
			const task = `mock:\ntool write ${JSON.stringify({ path: "held.txt", content: "held" })}\nnext\ntext "held result"`;
			const running = runtime.session.prompt(spawnScript("worker", task));
			void running.catch(() => undefined);
			await vi.waitFor(() => expect(turns.some((turn) => samePath(turn, ["worker"]))).toBe(true), { timeout: 15_000 });
			const node = provider.snapshot().nodes.find((candidate) => JSON.stringify(candidate.path) === '["worker"]')!;
			await provider.setHold({ path: node.path, incarnation: node.incarnation, held: true });
			release();
			await vi.waitFor(() => expect(turns.filter((turn) => samePath(turn, ["worker"])).length).toBeGreaterThan(1), { timeout: 15_000 });
			await vi.waitFor(() => expect(provider.snapshot().nodes.find((candidate) => candidate.path[0] === "worker")?.heldSettlement).toBe("idle"), { timeout: 15_000 });
			const original = turns.filter((turn) => samePath(turn, ["worker"]))[1];
			expect(original.cwd).toBe(workspace.cwd);
			const heldStarts = starts.filter((source) => samePath(source, ["worker"]));
			expect(heldStarts.length).toBeGreaterThanOrEqual(2);
			expect(heldStarts[1]).toMatchObject({ sessionId: original.sessionId, cwd: workspace.cwd });
			persistedAssistant(original);
			await provider.teardown({ path: node.path, incarnation: node.incarnation });
			await provider.resurrect({ parentPath: [], localId: "reborn", sessionId: original.sessionId, task: 'mock:\ntext "reborn"', channels: [] });
			await vi.waitFor(() => expect(turns.some((turn) => samePath(turn, ["reborn"]))).toBe(true), { timeout: 15_000 });
			const reborn = turns.find((turn) => samePath(turn, ["reborn"]))!;
			expect(reborn.sessionId).toBe(original.sessionId);
			expect(reborn.cwd).toBe(workspace.cwd);
			expect(reborn.messageEntryId).not.toBe(original.messageEntryId);
			expect(starts.some((source) => samePath(source, ["reborn"]) && source.sessionId === reborn.sessionId && source.cwd === workspace.cwd)).toBe(true);
			persistedAssistant(reborn);
			await running;
		} finally {
			release();
			await runtime.dispose();
		}
	}, 45_000);

	it("delivers a restored child's startup turn without a view", async () => {
		const workspace = makeWorkspace();
		const firstRoot = await openRoot(workspace);
		const initial: TurnSource[] = [];
		let rootFile: string;
		try {
			expect(typeof firstRoot.provider.subscribeTurnStart).toBe("function");
			firstRoot.provider.subscribeTurnEnd!(async (source) => { initial.push(source); });
			await firstRoot.runtime.session.prompt(spawnScript("worker", 'mock:\ntext "initial"'));
			await vi.waitFor(() => expect(initial.some((turn) => samePath(turn, ["worker"]))).toBe(true), { timeout: 15_000 });
			await vi.waitFor(() => expect(firstRoot.provider.snapshot().nodes.find((node) => node.path[0] === "worker")?.state).toBe("idle"), { timeout: 15_000 });
			rootFile = firstRoot.runtime.session.sessionFile!;
		} finally {
			await firstRoot.runtime.dispose();
		}
		const childId = initial.find((turn) => samePath(turn, ["worker"]))!.sessionId;
		const extensionDir = path.join(workspace.cwd, ".pi", "extensions");
		fs.mkdirSync(extensionDir, { recursive: true });
		fs.writeFileSync(path.join(extensionDir, "resume.ts"), `
			export default function (pi) {
				pi.on("session_start", (event, ctx) => {
					if (event.reason === "resume" && ctx.sessionManager.getSessionId() === ${JSON.stringify(childId)}) {
						pi.sendMessage({ customType: "resume-test", content: "resume", display: false }, { triggerTurn: true });
					}
				});
			}
		`);
		const restored: TurnSource[] = [];
		const restoredStarts: TurnStartSource[] = [];
		const reopened = await openRoot(workspace, {
			sessionFile: rootFile,
			onProvider: (provider) => {
				provider.subscribeTurnStart!(async (source) => { restoredStarts.push(source); });
				provider.subscribeTurnEnd!(async (source) => { restored.push(source); });
			},
		});
		try {
			await vi.waitFor(() => expect(restored.some((turn) => samePath(turn, ["worker"]))).toBe(true), { timeout: 15_000 });
			const source = restored.find((turn) => samePath(turn, ["worker"]))!;
			expect(source.sessionId).toBe(childId);
			expect(source.cwd).toBe(workspace.cwd);
			expect(restoredStarts.some((start) => samePath(start, ["worker"]) && start.sessionId === childId && start.cwd === workspace.cwd)).toBe(true);
			persistedAssistant(source);
		} finally {
			await reopened.runtime.dispose();
		}
	}, 45_000);

	it("delivers an actual aborted child boundary during shutdown while closing controls", async () => {
		const workspace = makeWorkspace();
		const { runtime, provider } = await openRoot(workspace);
		const ends: TurnSource[] = [];
		try {
			provider.subscribeTurnEnd!(async (source) => { ends.push(source); });
			await runtime.session.prompt(spawnScript("worker", 'mock:\ntext ["started", 60000, " finished"]'));
			await vi.waitFor(() => expect(provider.snapshot().nodes.some((node) => JSON.stringify(node.path) === '["worker"]')).toBe(true), { timeout: 15_000 });
			const node = provider.snapshot().nodes.find((candidate) => JSON.stringify(candidate.path) === '["worker"]')!;
			const lease = await provider.acquire({ path: node.path, incarnation: node.incarnation });
			const leaseEvents: string[] = [];
			lease.subscribe((event) => { leaseEvents.push(event.kind); });
			await vi.waitFor(() => expect(lease.session.state.streamingMessage).toBeDefined(), { timeout: 15_000 });

			await runtime.dispose();
			expect(leaseEvents).toContain("closed");
			expect(() => lease.session).toThrow();
			await expect(provider.stop({ path: node.path, incarnation: node.incarnation, expectedSessionId: node.sessionId })).rejects.toThrow();
			expect(ends).toHaveLength(1);
			expect(ends[0]).toMatchObject({ sessionId: node.sessionId, childPath: ["worker"] });
			persistedAssistant(ends[0]);
		} finally {
			await runtime.dispose();
		}
	}, 30_000);

	it("publishes from a replacement native session with its new identity", async () => {
		const workspace = makeWorkspace();
		const turns: TurnSource[] = [];
		const entriesAtEnd: ReturnType<typeof persistedEntries>[] = [];
		const starts: TurnStartSource[] = [];
		const config = childConfig("", workspace.sessionDir, ["worker", "scout"]);
		config.target = { kind: "new", cwd: workspace.cwd, sessionDir: workspace.sessionDir };
		config.scope.services = {
			control: new SubagentControlPort(),
			boards: new BoardDirectory(),
			toolProgress: new RunningToolProgress(),
			trackRestore: () => undefined,
			publishTurnStart: async (source) => { starts.push(source); },
			publishTurnEnd: async (source) => { turns.push(source); entriesAtEnd.push(persistedEntries(source)); },
		};
		const child = await createManagedChildSession(config, { agentDir: workspace.agentDir }, {
			onEvent: () => {},
			onSessionChanged: () => {},
			onShutdownRequested: () => {},
		});
		try {
			await child.session.prompt('mock:\ntext "first"');
			expect(turns).toHaveLength(1);
			const first = turns[0];
			expect(first).toMatchObject({ sessionId: child.sessionId, cwd: workspace.cwd, childPath: ["worker", "scout"] });
			expect(starts[0]).toMatchObject({ sessionId: first.sessionId, sessionFile: first.sessionFile, cwd: workspace.cwd, childPath: first.childPath });
			persistedAssistant(first);
			expect(first.turnEndEntryId).toBe(first.messageEntryId);

			await child.runtime.newSession();
			await child.session.prompt([
				"mock:",
				`tool write ${JSON.stringify({ path: "replacement-first.txt", content: "first" })}`,
				`tool write ${JSON.stringify({ path: "replacement-last.txt", content: "last" })}`,
				"next",
				'text "replacement"',
			].join("\n"));
			expect(turns).toHaveLength(3);
			const replacement = turns[1];
			expect(replacement).toMatchObject({ sessionId: child.sessionId, cwd: workspace.cwd, childPath: ["worker", "scout"] });
			expect(starts[1]).toMatchObject({ sessionId: replacement.sessionId, sessionFile: replacement.sessionFile, cwd: workspace.cwd, childPath: replacement.childPath });
			expect(replacement.sessionId).not.toBe(first.sessionId);
			expectPersistedToolTurn(replacement, entriesAtEnd[1]);
		} finally {
			await child.dispose();
		}
	}, 30_000);
});
