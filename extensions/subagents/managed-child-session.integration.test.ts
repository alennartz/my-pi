import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, createEventBus, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionRuntimeFactory } from "@earendil-works/pi-coding-agent";
import { discoverProvider } from "@pimote/sdk/subagents";
import type { SubagentPresentationProvider } from "@pimote/sdk/subagents";
import { childAgentPath, formatAgentPath } from './agent-path.js';
import type { AgentPath } from './agent-path.js';
import { createManagedChildSession } from './managed-child-session.js';
import type { ChildSessionConfig } from './managed-child-session.js';
import type { MessagePort } from "./message-router.js";
import { SubagentControlPort } from "./control-port.js";
import { RunningToolProgress } from "./tool-progress.js";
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
				channels: ["parent"],
			},
			uplink: { subscribe: () => () => undefined } as unknown as MessagePort,
			services: { control: new SubagentControlPort(), toolProgress: new RunningToolProgress(), trackRestore: () => undefined, publishTurnEnd: async () => undefined },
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

type TurnSource = {
	sessionId: string;
	messageEntryId: string;
	sessionFile?: string;
	childPath?: readonly string[];
};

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

function persistedAssistant(source: TurnSource) {
	if (!source.sessionFile) {throw new Error("Child turn has no session file");}
	const entries = fs.readFileSync(source.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	expect(entries[0]).toMatchObject({ type: "session", id: source.sessionId });
	const entry = entries.find((candidate) => candidate.id === source.messageEntryId);
	expect(entry).toMatchObject({ type: "message", message: { role: "assistant" } });
	return entry;
}

function spawnScript(id: string, task: string): string {
	return `mock:\ntool subagent ${JSON.stringify({ agents: [{ id, task, channels: [] }] })}\nnext\ntext "done"`;
}

function samePath(source: TurnSource, expected: string[]): boolean {
	return JSON.stringify(source.childPath) === JSON.stringify(expected);
}

describe("managed child turn delivery", () => {
	it("awaits an unwatched nested child's persisted turn before its next tool effect", async () => {
		const workspace = makeWorkspace();
		const { runtime, provider } = await openRoot(workspace);
		const turns: TurnSource[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		try {
			provider.subscribeTurnEnd!(async (source) => {
				if (!samePath(source, ["worker", "scout"])) {return;}
				turns.push(source);
				if (turns.length === 1) {await gate;}
			});
			const scoutTask = [
				"mock:",
				`tool write ${JSON.stringify({ path: "first.txt", content: "first" })}`,
				"next",
				`tool write ${JSON.stringify({ path: "second.txt", content: "second" })}`,
				"next",
				'text "finished"',
			].join("\n");
			const running = runtime.session.prompt(spawnScript("worker", spawnScript("scout", scoutTask)));
			void running.catch(() => undefined);
			await vi.waitFor(() => expect(turns.length).toBeGreaterThan(0), { timeout: 15_000 });
			const first = turns[0];
			const entry = persistedAssistant(first);
			expect(entry.message.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "write" }));
			expect(fs.readFileSync(path.join(workspace.cwd, "first.txt"), "utf8")).toBe("first");
			for (let i = 0; i < 5; i++) {await new Promise<void>((resolve) => { setImmediate(resolve); });}
			expect(fs.existsSync(path.join(workspace.cwd, "second.txt"))).toBe(false);

			release();
			await vi.waitFor(() => expect(turns.length).toBeGreaterThan(1), { timeout: 15_000 });
			expect(fs.readFileSync(path.join(workspace.cwd, "second.txt"), "utf8")).toBe("second");
			expect(turns[1].messageEntryId).not.toBe(first.messageEntryId);
			persistedAssistant(turns[1]);
			await running;
		} finally {
			release();
			await runtime.dispose();
		}
	}, 30_000);

	it("delivers held child turns and continues after resurrection without a view", async () => {
		const workspace = makeWorkspace();
		const { runtime, provider } = await openRoot(workspace);
		const turns: TurnSource[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		try {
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
			persistedAssistant(original);
			await provider.teardown({ path: node.path, incarnation: node.incarnation });
			await provider.resurrect({ parentPath: [], localId: "reborn", sessionId: original.sessionId, task: 'mock:\ntext "reborn"', channels: [] });
			await vi.waitFor(() => expect(turns.some((turn) => samePath(turn, ["reborn"]))).toBe(true), { timeout: 15_000 });
			const reborn = turns.find((turn) => samePath(turn, ["reborn"]))!;
			expect(reborn.sessionId).toBe(original.sessionId);
			expect(reborn.messageEntryId).not.toBe(original.messageEntryId);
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
		const reopened = await openRoot(workspace, {
			sessionFile: rootFile,
			onProvider: (provider) => {
				provider.subscribeTurnEnd!(async (source) => { restored.push(source); });
			},
		});
		try {
			await vi.waitFor(() => expect(restored.some((turn) => samePath(turn, ["worker"]))).toBe(true), { timeout: 15_000 });
			const source = restored.find((turn) => samePath(turn, ["worker"]))!;
			expect(source.sessionId).toBe(childId);
			persistedAssistant(source);
		} finally {
			await reopened.runtime.dispose();
		}
	}, 45_000);

	it("publishes from a replacement native session with its new identity", async () => {
		const workspace = makeWorkspace();
		const turns: TurnSource[] = [];
		const config = childConfig("", workspace.sessionDir, ["worker", "scout"]);
		config.target = { kind: "new", cwd: workspace.cwd, sessionDir: workspace.sessionDir };
		config.scope.services = {
			control: new SubagentControlPort(),
			toolProgress: new RunningToolProgress(),
			trackRestore: () => undefined,
			publishTurnEnd: async (source) => { turns.push(source); },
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
			expect(first).toMatchObject({ sessionId: child.sessionId, childPath: ["worker", "scout"] });
			persistedAssistant(first);

			await child.runtime.newSession();
			await child.session.prompt('mock:\ntext "replacement"');
			expect(turns).toHaveLength(2);
			const replacement = turns[1];
			expect(replacement).toMatchObject({ sessionId: child.sessionId, childPath: ["worker", "scout"] });
			expect(replacement.sessionId).not.toBe(first.sessionId);
			persistedAssistant(replacement);
		} finally {
			await child.dispose();
		}
	}, 30_000);
});
