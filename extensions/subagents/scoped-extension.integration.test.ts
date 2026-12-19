import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const managed = vi.hoisted(() => {
	let sequence = 0;
	const created: { config: any; dependencies: any; hooks: any; child: any }[] = [];
	let onCreate: ((entry: { config: any; dependencies: any; hooks: any; child: any }) => Promise<void>) | undefined;
	const createManagedChildSession = vi.fn(async (config: any, dependencies: any, hooks: any) => {
		const localId = config.path.at(-1);
		const sessionId = `session-${localId}-${++sequence}`;
		const sessionDir = config.target.sessionDir;
		const sessionFile = config.target.kind === "resume"
			? config.target.sessionFile
			: path.join(sessionDir, `100_${sessionId}.jsonl`);
		const session: any = {
			sessionId,
			sessionFile,
			sessionManager: { getCwd: () => config.target.cwd ?? "/restored-cwd", getEntries: () => [] },
			getSessionStats: () => ({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0, assistantMessages: 0,
			}),
		};
		const child: any = {
			runtime: { session },
			eventBus: {},
			session,
			sessionId,
			sessionFile,
			submit: vi.fn(async () => {}),
			abort: vi.fn(async () => {}),
			dispose: vi.fn(async () => {}),
		};
		const entry = { config, dependencies, hooks, child };
		created.push(entry);
		await onCreate?.(entry);
		return child;
	});
	return {
		created,
		createManagedChildSession,
		setOnCreate(callback: (entry: { config: any; dependencies: any; hooks: any; child: any }) => Promise<void>) {
			onCreate = callback;
		},
		reset() {
			sequence = 0;
			created.length = 0;
			onCreate = undefined;
			createManagedChildSession.mockClear();
		},
	};
});

vi.mock("./managed-child-session.js", () => ({
	createManagedChildSession: managed.createManagedChildSession,
}));

vi.mock("./rpc-child.js", () => ({
	RpcChild: class {
		constructor() {
			throw new Error("the in-process extension must not create RpcChild instances");
		}
	},
}));

vi.mock("./broker.js", () => ({
	Broker: class {
		constructor() {
			throw new Error("the in-process extension must not create socket brokers");
		}
	},
}));

import { createSubagentsExtension } from './scoped-extension.js';
import type { SubagentScope } from './scoped-extension.js';
import { SUBAGENT_PROVIDER_REQUEST, SUBAGENT_PROVIDER_RESPONSE } from "@pimote/sdk/subagents";
import type { SubagentBoardEvent, SubagentBoards, SubagentRuntimeRef, SubagentTopologyEvent } from "@pimote/sdk/subagents";
// vi.spyOn replaces a method on the module namespace object.
// oxlint-disable-next-line import/no-namespace
import * as agentDiscovery from "./agents.js";
import type { AgentPath } from "./agent-path.js";
import { appendAgentAdded, ensurePersistence } from "./persistence.js";
import { AgentSessionRegistry } from "./agent-session-registry.js";
import type { BoardPort, BoardPost } from "./team-board.js";
import type { JsonValue } from "@earendil-works/pi-ai";

const key = (agentPath: AgentPath): string => JSON.stringify(agentPath);

async function tick(): Promise<void> {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

type RegisteredTool = {
	name: string;
	execute: (toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: ((update: any) => void) | undefined, ctx: any) => Promise<any>;
};

function makePi(options: { activeTools?: string[] } = {}) {
	const tools = new Map<string, RegisteredTool>();
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, any>();
	const activeTools = options.activeTools ?? [
		"list_models", "subagent", "fork", "board_read", "board_post", "check_status",
		"teardown", "resurrect", "wait", "interrupt",
	];
	const pi = {
		registerTool: vi.fn((tool: RegisteredTool) => tools.set(tool.name, tool)),
		registerCommand: vi.fn((name: string, command: any) => commands.set(name, command)),
		on: vi.fn((event: string, handler: (...args: any[]) => any) => handlers.set(event, handler)),
		getCommands: vi.fn(() => []),
		getActiveTools: vi.fn(() => activeTools),
		getThinkingLevel: vi.fn(() => "medium"),
		sendMessage: vi.fn((message: { customType: string; content: string; details?: unknown }) => committedEntries.push({ type: "custom_message", ...message })),
		appendEntry: vi.fn(),
	};
	return { pi, tools, handlers, commands };
}

/** The parent session's committed branch. */
const committedEntries: (
	| { type: "custom_message"; customType: string; content: string; details?: unknown }
	| { type: "message"; message: { role: "toolResult"; toolName: string; isError: boolean; content: unknown; details?: unknown } }
)[] = [];

function makeContext(parentSessionFile: string, overrides: Record<string, JsonValue> = {}) {
	return {
		cwd: path.dirname(parentSessionFile),
		mode: "tui",
		hasUI: true,
		ui: {
			notify: vi.fn(),
			setWidget: vi.fn(),
			setStatus: vi.fn(),
			setTitle: vi.fn(),
			confirm: vi.fn(async () => false),
			select: vi.fn(async () => undefined),
			input: vi.fn(async () => undefined),
		},
		sessionManager: {
			getSessionFile: () => parentSessionFile,
			getSessionId: () => "root-session",
			getSessionName: () => "parent",
			getLeafId: (): string | null => null,
			getBranch: () => committedEntries,
		},
		modelRegistry: {
			getAvailable: vi.fn(() => [{
				provider: "provider",
				id: "model",
				contextWindow: 200_000,
				cost: { input: 1, output: 2, cacheRead: 0.25 },
			}]),
		},
		model: { id: "model" },
		isProjectTrusted: () => true,
		isIdle: () => true,
		signal: undefined,
		abort: vi.fn(),
		hasPendingMessages: () => false,
		shutdown: vi.fn(),
		getContextUsage: () => undefined,
		compact: vi.fn(),
		getSystemPrompt: () => "",
		...overrides,
	};
}

async function execute(tools: Map<string, RegisteredTool>, name: string, params: unknown, ctx: unknown) {
	const tool = tools.get(name);
	if (!tool) {throw new Error(`Tool ${name} was not registered`);}
	return tool.execute("call-1", params, undefined, undefined, ctx);
}

function runTool(
	tools: Map<string, RegisteredTool>,
	name: string,
	params: unknown,
	ctx: unknown,
	options: { toolCallId?: string; signal?: AbortSignal } = {},
) {
	const tool = tools.get(name);
	if (!tool) {throw new Error(`Tool ${name} was not registered`);}
	const updates: any[] = [];
	const result: Promise<any> = tool.execute(options.toolCallId ?? "call-1", params, options.signal, (update) => updates.push(update), ctx);
	return { result, updates };
}

async function startSession(handlers: Map<string, (...args: any[]) => any>, ctx: unknown): Promise<void> {
	await handlers.get("session_start")?.({ reason: "new" }, ctx);
	await new Promise((resolve) => { setTimeout(resolve, 0); });
}

let tmpRoot: string | undefined;

beforeEach(() => {
	committedEntries.length = 0;
	managed.reset();
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "scoped-subagents-test-"));
});

afterEach(() => {
	vi.restoreAllMocks();
	if (tmpRoot) {fs.rmSync(tmpRoot, { recursive: true, force: true });}
	tmpRoot = undefined;
});

describe("child-scoped extension routing", () => {
	it("waits for session_start initialization before running a tool", async () => {
		let releaseDiscovery!: () => void;
		const discoveryGate = new Promise<void>((resolve) => {
			releaseDiscovery = resolve;
		});
		const discovery = vi.spyOn(agentDiscovery, "discoverPackageAgents").mockImplementation(async () => {
			await discoveryGate;
			return { user: [], project: [] };
		});
		try {
			const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
			fs.writeFileSync(parentSessionFile, "");
			const { pi, tools, handlers } = makePi();
			await createSubagentsExtension({ kind: "root" })(pi as any);
			const ctx = makeContext(parentSessionFile);
			const promptEvent = { systemPrompt: "base", systemPromptOptions: { sections: {} } };
			const promptPreparation = handlers.get("before_agent_start")?.(promptEvent, ctx);
			const starting = handlers.get("session_start")?.({ reason: "new" }, ctx);
			await vi.waitFor(() => expect(discovery).toHaveBeenCalled());

			let settled = false;
			const listing = execute(tools, "list_models", {}, ctx).finally(() => {
				settled = true;
			});
			await Promise.resolve();
			expect(settled).toBe(false);

			releaseDiscovery();
			await starting;
			await promptPreparation;
			expect(promptEvent.systemPromptOptions.sections["subagents"]).toContain("Model Tiers");
			await expect(listing).resolves.toMatchObject({ content: [{ type: "text" }] });
		} finally {
			discovery.mockRestore();
		}
	});

	it("posts through the child's uplink and reads the same ordered history from both sides", async () => {
		const root = await rootSession();
		const child = await childSession(root.worker);
		for (const { tools } of [root, child]) {
			expect(tools.has("send")).toBe(false);
			expect(tools.has("respond")).toBe(false);
		}
		const posted = await execute(child.tools, "board_post", { message: "build is green" }, child.ctx);
		expect(posted.structuredContent).toMatchObject({
			board: "local",
			post: { sequence: 2, kind: "post", author: "worker", message: "build is green", mentions: [] },
		});
		expect(JSON.parse(posted.content[0].text)).toEqual(posted.structuredContent);
		const read = await execute(root.tools, "board_read", {}, root.ctx);
		expect(read.structuredContent).toMatchObject({
			board: "downstream",
			members: ["parent", "worker"],
			latest: 2,
			posts: [
				{ sequence: 1, kind: "assignment", author: "parent", message: expect.stringContaining("inspect"), mentions: ["worker"] },
				posted.structuredContent.post,
			],
		});
		expect(JSON.parse(read.content[0].text)).toEqual(read.structuredContent);
		const local = await execute(child.tools, "board_read", {}, child.ctx);
		expect(local.structuredContent.posts).toEqual(read.structuredContent.posts);
		expect(subagentNotices(root.pi)).toEqual([]);
		expect(subagentNotices(child.pi)).toEqual([]);
		await expect(execute(root.tools, "board_read", { board: "local" }, root.ctx)).rejects.toThrow(/local/i);
	});

	it("makes assignments public without interpreting mentions in the task or starting extra turns", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		const task = "Review @all, @worker and @parent syntax";
		await execute(root.tools, "subagent", { agents: [{ id: "peer", task }] }, root.ctx);
		const peer = await childSession(managed.created[1]);
		const page = await execute(worker.tools, "board_read", { limit: 1 }, worker.ctx);
		expect(page.structuredContent).toMatchObject({
			members: ["parent", "worker", "peer"],
			latest: 2,
			posts: [{ kind: "assignment", message: expect.stringContaining(task), mentions: ["peer"] }],
			truncated: true,
			nextBefore: 2,
		});
		const older = await execute(peer.tools, "board_read", { before: page.structuredContent.nextBefore }, peer.ctx);
		expect(older.structuredContent).toMatchObject({ latest: 2, posts: [{ sequence: 1, mentions: ["worker"] }], truncated: false });
		expect(subagentNotices(root.pi)).toEqual([]);
		expect(subagentNotices(worker.pi)).toEqual([]);
		expect(subagentNotices(peer.pi)).toEqual([]);
	});

	it("wakes only the mentioned peer while making the post readable to the whole team", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(root.tools, "subagent", { agents: [{ id: "peer", task: "check" }] }, root.ctx);
		const peer = await childSession(managed.created[1]);
		const message = "@peer please check the tests";
		const posted = await execute(worker.tools, "board_post", { message }, worker.ctx);
		await tick();
		expect(posted.structuredContent.post.mentions).toEqual(["peer"]);
		expect(subagentNotices(peer.pi)).toEqual([[expect.objectContaining({
			content: expect.stringContaining('<board_post board="local" from="worker" sequence="3">'),
		}), { triggerTurn: true }]]);
		expect(subagentNotices(worker.pi)).toEqual([]);
		expect(subagentNotices(root.pi)).toEqual([]);
		const page = await execute(root.tools, "board_read", {}, root.ctx);
		expect(page.structuredContent.posts.at(-1)).toEqual(posted.structuredContent.post);

		const reply = await execute(peer.tools, "board_post", { message: "@all @parent checks passed" }, peer.ctx);
		await tick();
		expect(reply.structuredContent.post.mentions).toEqual(["parent", "worker"]);
		expect(noticesContaining(root.pi, "checks passed")).toHaveLength(1);
		expect(noticesContaining(worker.pi, "checks passed")).toHaveLength(1);
		expect(noticesContaining(peer.pi, "checks passed")).toEqual([]);
	});

	it("never wakes the team for a literal, an email or a cross-team address", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		const literal = await execute(root.tools, "board_post", {
			message: String.raw`Contact review@worker about \@all and \@worker.`,
		}, root.ctx);
		expect(literal.structuredContent.post.mentions).toEqual([]);
		await expect(execute(root.tools, "board_post", { message: "@all @worker/child wait" }, root.ctx))
			.rejects.toThrow(/worker\/child/);
		await tick();
		expect(subagentNotices(worker.pi)).toEqual([]);
	});

	it("detaches the child's listener on session shutdown and renders the scoped model catalog", async () => {
		const root = await rootSession();
		const { pi, tools, handlers, ctx } = await childSession(root.worker);
		const models = await execute(tools, "list_models", {}, ctx);
		expect(models.content[0].text).toContain("provider/model");
		expect(models.content[0].text).toContain("200000");
		expect(models.content[0].text).toContain("1.00");

		await handlers.get("session_shutdown")?.({}, ctx);
		await expect(execute(tools, "board_post", { message: "@parent too late" }, ctx))
			.rejects.toThrow(/shutting down/i);
		await execute(root.tools, "board_post", { message: "@worker after shutdown" }, root.ctx);
		await tick();
		expect(subagentNotices(pi)).toEqual([]);
	});

	it("uses the supplied child registry and path when recursively spawning a grandchild", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(worker.tools, "subagent", { agents: [{ id: "researcher", task: "delegate" }] }, worker.ctx);
		const researcher = await childSession(managed.created[1]);
		const childRegistry: AgentSessionRegistry = root.worker.config.scope.registry;
		const createChildren = vi.spyOn(childRegistry, "createChildren");
		await execute(researcher.tools, "subagent", { agents: [{ id: "scout", task: "inspect" }] }, researcher.ctx);

		const grandchildPath = ["worker", "researcher", "scout"];
		expect(createChildren).toHaveBeenCalledWith(
			["worker", "researcher"],
			[expect.objectContaining({
				localId: "scout",
				task: "inspect",
				hooks: expect.objectContaining({
					onEvent: expect.any(Function),
					onDiagnostic: expect.any(Function),
					onSessionChanged: expect.any(Function),
					onShutdownRequested: expect.any(Function),
				}),
			})],
		);
		expect(managed.createManagedChildSession).toHaveBeenCalledTimes(3);
		const scout = managed.created[2];
		expect(scout.config).toMatchObject({
			path: grandchildPath,
			scope: {
				registry: childRegistry,
				path: grandchildPath,
				identity: { id: "scout" },
			},
		});
		expect(childRegistry.getSnapshot(grandchildPath)).toMatchObject({
			path: grandchildPath,
			parentPath: ["worker", "researcher"],
			localId: "scout",
		});
		expect(childRegistry.listChildren(["worker", "researcher"])).toEqual([
			expect.objectContaining({ path: grandchildPath }),
		]);
		const recursiveRequest = createChildren.mock.calls[0][1][0];
		const managerSessionChanged = vi.spyOn(recursiveRequest.hooks, "onSessionChanged");
		const replacement = {
			sessionId: "replacement-scout",
			sessionFile: "/sessions/replacement-scout.jsonl",
			cwd: "/replacement-project",
		};
		scout.hooks.onSessionChanged(replacement);
		expect(managerSessionChanged).toHaveBeenCalledWith(replacement);
		expect(childRegistry.getSnapshot(grandchildPath)).toMatchObject(replacement);
		expect(scout.config.scope.uplink).not.toBe(researcher.uplink);
	});

	it("requires a board at the middle tier and keeps same-named peers on different teams isolated", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(root.tools, "subagent", { agents: [{ id: "peer", task: "outer task" }] }, root.ctx);
		const outerPeer = await childSession(managed.created[1]);
		await execute(worker.tools, "subagent", { agents: [{ id: "peer", task: "inner task" }] }, worker.ctx);
		const innerPeer = await childSession(managed.created[2]);

		await expect(execute(worker.tools, "board_read", {}, worker.ctx)).rejects.toThrow(/local|downstream/i);
		await expect(execute(worker.tools, "board_post", { message: "@all ambiguous" }, worker.ctx))
			.rejects.toThrow(/local|downstream/i);
		await execute(worker.tools, "board_post", { board: "local", message: "@peer outer note" }, worker.ctx);
		await execute(worker.tools, "board_post", { board: "downstream", message: "@all inner note" }, worker.ctx);
		await execute(innerPeer.tools, "board_post", { message: "@parent inner reply" }, innerPeer.ctx);
		await tick();

		expect(subagentNotices(outerPeer.pi)).toHaveLength(1);
		expect(noticesContaining(outerPeer.pi, "@peer outer note")).toHaveLength(1);
		expect(subagentNotices(innerPeer.pi)).toHaveLength(1);
		expect(noticesContaining(innerPeer.pi, "@all inner note")).toHaveLength(1);
		expect(subagentNotices(worker.pi)).toEqual([[expect.objectContaining({
			content: expect.stringContaining('<board_post board="downstream" from="peer" sequence="3">'),
		}), { triggerTurn: true }]]);
		expect(subagentNotices(root.pi)).toEqual([]);
		const upper = await execute(worker.tools, "board_read", { board: "local" }, worker.ctx);
		const lower = await execute(worker.tools, "board_read", { board: "downstream" }, worker.ctx);
		expect(upper.structuredContent).toMatchObject({
			members: ["parent", "worker", "peer"],
			posts: [{ kind: "assignment" }, { message: expect.stringContaining("outer task") }, { author: "worker", message: "@peer outer note" }],
		});
		expect(lower.structuredContent).toMatchObject({
			members: ["parent", "peer"],
			posts: [{ message: expect.stringContaining("inner task") }, { author: "parent", message: "@all inner note" }, { author: "peer", message: "@parent inner reply" }],
		});
	});

	it("uses explicit child scope rather than a conflicting process-wide parent link", async () => {
		const previous = process.env.PI_PARENT_LINK;
		process.env.PI_PARENT_LINK = JSON.stringify({ id: "wrong-child", brokerSocket: "/tmp/stale.sock" });
		try {
			const root = await rootSession();
			const child = await childSession(root.worker);
			await execute(child.tools, "board_post", { message: "@parent scope wins" }, child.ctx);
			await tick();
			expect(noticesContaining(root.pi, "scope wins")).toHaveLength(1);
		} finally {
			if (previous === undefined) {delete process.env.PI_PARENT_LINK;}
			else {process.env.PI_PARENT_LINK = previous;}
		}
	});

	it("parks notifications without a turn when the run was aborted", async () => {
		const root = await rootSession();
		const { pi, handlers, ctx } = await childSession(root.worker);
		const aborting = { ...ctx, signal: { aborted: true } };

		await handlers.get("agent_start")?.({ type: "agent_start" }, ctx);
		await handlers.get("tool_execution_start")?.({ toolCallId: "t1", toolName: "bash" }, ctx);
		await execute(root.tools, "board_post", { message: "@worker stop that" }, root.ctx);
		await tick();
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(handlers.get("turn_end")?.({ type: "turn_end", outcome: "aborted" }, aborting)).toBeUndefined();
		expect(pi.sendMessage).not.toHaveBeenCalled();

		await handlers.get("agent_end")?.({
			type: "agent_end",
			willRetry: false,
			messages: [{ role: "assistant", stopReason: "aborted", content: [] }],
		}, aborting);
		await handlers.get("agent_settled")?.({ type: "agent_settled", aborted: true }, ctx);

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining("stop that") }),
			{ triggerTurn: false },
		);
	});

	it("still wakes the agent with queued notifications after a normal run ends", async () => {
		const root = await rootSession();
		const { pi, handlers, ctx } = await childSession(root.worker);

		await handlers.get("agent_start")?.({ type: "agent_start" }, ctx);
		await handlers.get("tool_execution_start")?.({ toolCallId: "t1", toolName: "bash" }, ctx);
		await execute(root.tools, "board_post", { message: "@worker more work" }, root.ctx);
		await handlers.get("agent_end")?.({
			type: "agent_end",
			willRetry: false,
			messages: [{ role: "assistant", stopReason: "stop", content: [] }],
		}, ctx);
		await handlers.get("agent_settled")?.({ type: "agent_settled" }, ctx);

		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining("more work") }),
			{ triggerTurn: true },
		);
	});
});

function makeEventBus() {
	const listeners = new Map<string, Set<(data: any) => void>>();
	const responses: { provider: any }[] = [];
	const topology: SubagentTopologyEvent[] = [];
	const watched = new Set<unknown>();
	return {
		responses,
		topology,
		on(name: string, listener: (data: any) => void) {
			const group = listeners.get(name) ?? new Set();
			group.add(listener);
			listeners.set(name, group);
			return () => group.delete(listener);
		},
		emit(name: string, data: any) {
			if (name === SUBAGENT_PROVIDER_RESPONSE) {
				responses.push(data);
				if (data.provider && !watched.has(data.provider)) {
					watched.add(data.provider);
					data.provider.subscribe((event: SubagentTopologyEvent) => topology.push(event));
				}
			}
			for (const listener of listeners.get(name) ?? []) {listener(data);}
		},
	};
}

async function rootSession() {
	const sessionFile = path.join(tmpRoot!, "root.jsonl");
	fs.writeFileSync(sessionFile, "");
	const root = makePi();
	const bus = makeEventBus();
	(root.pi as any).events = bus;
	await createSubagentsExtension({ kind: "root" })(root.pi as any);
	const ctx = makeContext(sessionFile);
	await startSession(root.handlers, ctx);
	await execute(root.tools, "subagent", { agents: [{ id: "worker", task: "inspect" }] }, ctx);
	const provider = bus.responses.at(-1)?.provider;
	const ref = (localId: string): SubagentRuntimeRef => {
		const node = provider.snapshot().nodes.find((candidate: any) => key(candidate.path) === key([localId]));
		return { path: node.path, incarnation: node.incarnation };
	};
	return { ...root, ctx, bus, provider, ref, worker: managed.created[0] };
}

async function childSession(entry: (typeof managed.created)[number], reason = "new") {
	const child = makePi();
	const ctx = makeContext(entry.child.sessionFile);
	ctx.sessionManager.getSessionId = () => entry.child.sessionId;
	await createSubagentsExtension(entry.config.scope)(child.pi as any);
	await child.handlers.get("session_start")?.({ reason }, ctx);
	const uplink: BoardPort = entry.config.scope.uplink;
	return { ...child, ctx, uplink };
}

function settleChild(entry: { hooks: any }, output: string, error?: string): void {
	entry.hooks.onEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: output }] } });
	entry.hooks.onEvent({
		type: "agent_end",
		willRetry: false,
		messages: error ? [{ role: "assistant", stopReason: "error", errorMessage: error }] : [],
	});
	entry.hooks.onEvent({ type: "agent_settled" });
}

function subagentNotices(pi: ReturnType<typeof makePi>["pi"]): [any, any][] {
	return pi.sendMessage.mock.calls.filter(([message]) => message.customType === "subagents") as [any, any][];
}

function noticesContaining(pi: ReturnType<typeof makePi>["pi"], text: string): [any, any][] {
	return subagentNotices(pi).filter(([message]) => message.content.includes(text));
}

async function expectPending(promise: Promise<unknown>): Promise<void> {
	let settled = false;
	void promise.then(() => { settled = true; }, () => { settled = true; });
	await tick();
	expect(settled).toBe(false);
}

describe("parent notices", () => {
	it("delivers a child completion to an idle parent as one turn-starting notice with a completion card", async () => {
		const root = await rootSession();
		root.pi.sendMessage.mockClear();
		settleChild(root.worker, "saved answer");
		await tick();

		const notices = subagentNotices(root.pi);
		expect(notices).toHaveLength(1);
		const [message, options] = notices[0];
		expect(options).toEqual({ triggerTurn: true });
		expect(message.content).toContain("<agent_idle");
		expect(message.content).toContain("saved answer");
		expect(message.details.subagent).toEqual([expect.objectContaining({
			kind: "completion",
			state: "complete",
			data: expect.objectContaining({ result: expect.objectContaining({ path: ["worker"], output: "saved answer" }) }),
		})]);
	});

	it("batches notices that arrive together into one message with one card each", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "scout", task: "look" }] }, root.ctx);
		root.pi.sendMessage.mockClear();
		settleChild(root.worker, "worker answer");
		settleChild(managed.created[1], "scout answer");
		await tick();

		const notices = subagentNotices(root.pi);
		expect(notices).toHaveLength(1);
		expect(notices[0][0].content).toContain("worker answer");
		expect(notices[0][0].content).toContain("scout answer");
		expect(notices[0][0].details.subagent.map((card: any) => card.data.result.path)).toEqual([["worker"], ["scout"]]);
	});

	it("keeps both result cards and the intervening board mention in a single batch", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "scout", task: "look" }] }, root.ctx);
		const scout = await childSession(managed.created[1]);
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		root.pi.sendMessage.mockClear();

		settleChild(root.worker, "worker answer");
		await execute(scout.tools, "board_post", { message: "@parent checked both screens" }, scout.ctx);
		settleChild(managed.created[1], "scout answer");
		root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx);

		const notices = subagentNotices(root.pi);
		expect(notices).toHaveLength(1);
		const [[notice, options]] = notices;
		expect(options).toEqual({ triggerTurn: false });
		expect(notice.content).toMatch(/worker answer[\s\S]*<board_post[\s\S]*scout answer/);
		const cards = root.provider.presenters.presentMessage({ ...notice, ownerPath: [] });
		expect(cards).toMatchObject([
			{ kind: "completion", data: { result: { path: ["worker"], output: "worker answer" } } },
			{ kind: "board_mention", data: { parameters: { board: "downstream", author: "scout", message: "@parent checked both screens" } } },
			{ kind: "completion", data: { result: { path: ["scout"], output: "scout answer" } } },
		]);
		expect(notice.details.noticeCount).toBe(3);
		expect(notice.details.boardPosts).toMatchObject([
			{ noticeIndex: 1, board: "downstream", author: "scout", message: "@parent checked both screens" },
		]);
	});

	it("adds notices to a running parent turn at the next boundary without starting a turn", async () => {
		const root = await rootSession();
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		root.pi.sendMessage.mockClear();
		settleChild(root.worker, "mid-run answer");
		await tick();
		expect(subagentNotices(root.pi)).toEqual([]);

		expect(root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx)).toEqual({ continue: true });
		expect(noticesContaining(root.pi, "mid-run answer")).toEqual([[expect.anything(), { triggerTurn: false }]]);
		expect(root.handlers.get("agent_before_settle")?.({ type: "agent_before_settle", outcome: "continue" }, root.ctx)).toBeUndefined();
	});

	it("delivers a completion while a view holds a lease on the child", async () => {
		const root = await rootSession();
		const lease = await root.provider.acquire(root.ref("worker"));
		root.pi.sendMessage.mockClear();
		settleChild(root.worker, "viewed answer");
		await tick();

		expect(noticesContaining(root.pi, "viewed answer")).toHaveLength(1);
		lease.release();
	});

	it("parks a completion an aborted wait did not deliver until the parent stops", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "scout", task: "look" }] }, root.ctx);
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		root.pi.sendMessage.mockClear();
		const controller = new AbortController();
		const waiting = runTool(root.tools, "wait", { agents: ["worker", "scout"] }, root.ctx, { signal: controller.signal });
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		settleChild(root.worker, "unread answer");
		controller.abort();

		await expect(waiting.result).rejects.toThrow("Wait cancelled.");
		await tick();
		expect(noticesContaining(root.pi, "unread answer")).toEqual([]);
		await root.handlers.get("agent_end")?.({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", stopReason: "aborted", content: [] }] }, root.ctx);
		await root.handlers.get("agent_settled")?.({ type: "agent_settled", aborted: true }, root.ctx);
		expect(noticesContaining(root.pi, "unread answer")).toEqual([[expect.objectContaining({ content: expect.stringContaining("<agent_idle") }), { triggerTurn: false }]]);
	});

	it("tells the parent about a user teardown as context without a turn", async () => {
		const root = await rootSession();
		const worker = root.provider.snapshot().nodes.find((node: any) => key(node.path) === key(["worker"]));
		root.pi.sendMessage.mockClear();
		await expect(root.provider.teardown(root.ref("worker"))).resolves.toMatchObject({ removed: true, sessionId: worker.sessionId });

		const notices = subagentNotices(root.pi);
		expect(notices).toHaveLength(1);
		const [message, options] = notices[0];
		expect(options).toEqual({ triggerTurn: false });
		expect(message.content).toContain("<agent_removed");
		expect(message.content).toContain("worker");
		expect(message.details.subagent).toEqual([expect.objectContaining({
			kind: "teardown",
			data: expect.objectContaining({
				parameters: expect.objectContaining({ source: "user" }),
				result: { affectedAgents: [expect.objectContaining({ path: ["worker"], sessionId: worker.sessionId, task: "inspect" })] },
			}),
		})]);
	});

	it("tells the parent about a user resurrection as context without a turn", async () => {
		const root = await rootSession();
		const first = root.worker.child;
		fs.mkdirSync(path.dirname(first.sessionFile), { recursive: true });
		fs.writeFileSync(first.sessionFile, "");
		await execute(root.tools, "teardown", { agent: "worker" }, root.ctx);
		root.pi.sendMessage.mockClear();

		const result = await root.provider.resurrect({ parentPath: [], localId: "restored", sessionId: first.sessionId, task: "continue", channels: [] });

		expect(result).toMatchObject({ path: ["restored"], sessionId: managed.created[1].child.sessionId });
		const notices = subagentNotices(root.pi);
		expect(notices).toHaveLength(1);
		const [message, options] = notices[0];
		expect(options).toEqual({ triggerTurn: false });
		expect(message.content).toContain("<agent_resurrected");
		expect(message.content).toContain(`session_id="${result.sessionId}"`);
		expect(message.details.subagent).toEqual([expect.objectContaining({
			kind: "resurrect",
			data: expect.objectContaining({
				parameters: expect.objectContaining({ source: "user" }),
				result: { affectedAgents: [expect.objectContaining({ path: ["restored"], sessionId: first.sessionId })] },
			}),
		})]);
	});

	it.each(["new", "resume", "reload"])("delivers mentions on child session %s", async (reason) => {
		const root = await rootSession();
		const child = await childSession(root.worker, reason);
		await execute(root.tools, "board_post", { message: `@worker ${reason}` }, root.ctx);
		await tick();
		expect(subagentNotices(child.pi)).toEqual([[expect.objectContaining({
			content: expect.stringContaining(`@worker ${reason}`),
		}), { triggerTurn: true }]]);
		await child.handlers.get("session_shutdown")?.({}, child.ctx);
	});

	it("escapes post bodies in notices and retains the original text without legacy message cards", async () => {
		const root = await rootSession();
		const child = await childSession(root.worker);
		const body = "<raw> & **body**\nnext";
		await execute(child.tools, "board_post", { message: `@parent ${body}` }, child.ctx);
		await execute(root.tools, "board_post", { message: `@worker ${body}` }, root.ctx);
		await tick();

		for (const [pi, board, author, sequence] of [[root.pi, "downstream", "worker", 2], [child.pi, "local", "parent", 3]] as const) {
			const notices = subagentNotices(pi);
			expect(notices).toHaveLength(1);
			const [[notification]] = notices;
			expect(notification.content).toContain(`<board_post board="${board}" from="${author}" sequence="${sequence}">`);
			expect(notification.content).toContain("&lt;raw&gt; &amp; **body**\nnext");
			expect(notification.details.boardPosts).toMatchObject([{ board, author, sequence, message: expect.stringContaining(body) }]);
			expect(notification.content).toContain("</board_post>");
			expect(notification.details?.subagent ?? []).toEqual([]);
		}
	});
});

describe("explicit hold", () => {
	it("lets a held child mention its parent without exposing or releasing its answer", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await root.provider.setHold({ ...root.ref("worker"), held: true });
		await execute(worker.tools, "board_post", { message: "@parent progress update" }, worker.ctx);
		settleChild(root.worker, "private answer");
		await tick();

		expect(noticesContaining(root.pi, "progress update")).toHaveLength(1);
		expect(noticesContaining(root.pi, "private answer")).toEqual([]);
		expect(root.provider.snapshot().nodes[0]).toMatchObject({ held: true, heldSettlement: "idle" });
		const page = await execute(root.tools, "board_read", {}, root.ctx);
		expect(page.structuredContent.posts).toMatchObject([{ kind: "assignment" }, { message: "@parent progress update" }]);

		await root.provider.setHold({ ...root.ref("worker"), held: false });
		await tick();
		expect(noticesContaining(root.pi, "private answer")).toHaveLength(1);
		expect(noticesContaining(root.pi, "progress update")).toHaveLength(1);
	});

	it("keeps a held child's answer from the parent until the user releases it", async () => {
		const root = await rootSession();
		await root.provider.setHold({ ...root.ref("worker"), held: true });
		root.pi.sendMessage.mockClear();
		settleChild(root.worker, "held answer");
		await tick();

		expect(subagentNotices(root.pi)).toEqual([]);
		expect(root.provider.snapshot().nodes.find((node: any) => key(node.path) === key(["worker"])))
			.toMatchObject({ held: true, heldSettlement: "idle" });

		await root.provider.setHold({ ...root.ref("worker"), held: false });
		await tick();
		expect(noticesContaining(root.pi, "held answer")).toEqual([[expect.objectContaining({ content: expect.stringContaining("<agent_idle") }), { triggerTurn: true }]]);
		expect(root.provider.snapshot().nodes.find((node: any) => key(node.path) === key(["worker"])))
			.toMatchObject({ held: false });
	});

	it("reports a held child to an active wait and delivers its answer through the wait on release", async () => {
		const root = await rootSession();
		await root.provider.setHold({ ...root.ref("worker"), held: true });
		settleChild(root.worker, "held answer");
		root.pi.sendMessage.mockClear();

		const waiting = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		expect(waiting.updates.at(-1).details.subagent).toMatchObject({
			kind: "await",
			state: "active",
			data: { result: { statuses: [{ path: ["worker"], state: "held" }] } },
		});
		await expectPending(waiting.result);

		await root.provider.setHold({ ...root.ref("worker"), held: false });
		const result = await waiting.result;
		expect(result.content[0].text).toContain("held answer");
		expect(result.structuredContent.agents).toEqual([expect.objectContaining({ id: "worker", status: "idle", output: "held answer" })]);
		await tick();
		expect(noticesContaining(root.pi, "held answer")).toEqual([]);
	});

	it("marks the released answer as a replacement when a new run started during the hold", async () => {
		const root = await rootSession();
		await root.provider.setHold({ ...root.ref("worker"), held: true });
		root.pi.sendMessage.mockClear();
		settleChild(root.worker, "first answer");
		root.worker.hooks.onEvent({ type: "agent_start" });
		settleChild(root.worker, "second answer");

		await root.provider.setHold({ ...root.ref("worker"), held: false });
		await tick();
		expect(noticesContaining(root.pi, "first answer")).toEqual([]);
		const [[message]] = noticesContaining(root.pi, "second answer");
		expect(message.content).toContain("may not be the one you are waiting for");
		expect(message.details.subagent).toEqual([expect.objectContaining({
			kind: "completion",
			data: expect.objectContaining({ result: expect.objectContaining({ output: "second answer", replacedHeldResult: true }) }),
		})]);
	});
});

describe("wait for child results", () => {
	it("snapshots all current children, including finished children but not later spawns", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "peer", task: "check" }] }, root.ctx);
		settleChild(root.worker, "already finished");
		const waiting = execute(root.tools, "wait", { agents: "all" }, root.ctx);
		await expectPending(waiting);
		await execute(root.tools, "subagent", { agents: [{ id: "later", task: "review" }] }, root.ctx);
		settleChild(managed.created[1], "just finished");
		await expect(waiting).resolves.toMatchObject({
			structuredContent: { reason: "completed", agents: [
				{ id: "worker", output: "already finished" },
				{ id: "peer", output: "just finished" },
			] },
		});
	});

	it("reports a named branch stalling despite a busy sibling, then allows an open wait for that sibling", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(root.tools, "subagent", { agents: [{ id: "peer", task: "independent" }] }, root.ctx);
		const selected = { agents: ["worker"] };
		const waiting = execute(root.tools, "wait", selected, root.ctx);
		await expectPending(waiting);
		const parked = execute(worker.tools, "wait", {}, worker.ctx);
		await expect(waiting).resolves.toMatchObject({
			structuredContent: { reason: "stalled", interrupted: true, agents: [{ id: "worker", status: "waiting" }] },
		});
		await expect(execute(root.tools, "wait", selected, root.ctx)).resolves.toMatchObject({
			structuredContent: { reason: "refused", interrupted: true },
		});
		const open = execute(root.tools, "wait", {}, root.ctx);
		await expectPending(open);
		settleChild(managed.created[1], "peer ready");
		await expect(open).resolves.toMatchObject({ structuredContent: { reason: "notice" } });
		await execute(root.tools, "board_post", { message: "@worker continue" }, root.ctx);
		await parked;
	});

	it("returns an awaited answer in the result instead of a separate notice", async () => {
		const root = await rootSession();
		root.pi.sendMessage.mockClear();
		const waiting = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		settleChild(root.worker, "saved answer");

		const result = await waiting.result;
		expect(result.content[0].text).toContain("saved answer");
		expect(result.structuredContent.agents).toEqual([expect.objectContaining({ id: "worker", status: "idle", output: "saved answer" })]);
		expect(result.details.subagent).toMatchObject({
			kind: "await",
			state: "complete",
			data: { result: { statuses: [expect.objectContaining({ path: ["worker"], state: "idle", output: "saved answer" })] } },
		});
		await tick();
		expect(noticesContaining(root.pi, "saved answer")).toEqual([]);
	});

	it("streams per-child statuses through onUpdate and serves them to late views", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "scout", task: "look" }] }, root.ctx);
		const waiting = runTool(root.tools, "wait", { agents: ["worker", "scout"] }, root.ctx, { toolCallId: "await-call" });
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		settleChild(root.worker, "worker answer");

		const latest = waiting.updates.at(-1);
		expect(latest.details.subagent).toMatchObject({
			kind: "await",
			state: "active",
			data: { parameters: { agents: ["worker", "scout"] }, result: { statuses: [
				expect.objectContaining({ path: ["worker"], state: "idle", output: "worker answer" }),
				expect.objectContaining({ path: ["scout"], state: "running" }),
			] } },
		});
		expect(root.provider.presenters.runningToolProgress({ sessionId: "root-session", toolCallId: "await-call" })).toEqual(latest.details);

		settleChild(managed.created[1], "scout answer");
		await waiting.result;
		expect(root.provider.presenters.runningToolProgress({ sessionId: "root-session", toolCallId: "await-call" })).toBeUndefined();
	});

	it("ends a wait as removed when the user tears down the awaited child", async () => {
		const root = await rootSession();
		const waiting = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));

		await root.provider.teardown(root.ref("worker"));
		const result = await waiting.result;
		expect(result.structuredContent.agents).toEqual([expect.objectContaining({ id: "worker", status: "removed" })]);
		expect(result.content[0].text).toContain("<agent_removed");
	});

	it("reports a user stop during a wait as stopped", async () => {
		const root = await rootSession();
		const waiting = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));

		await root.provider.stop({ ...root.ref("worker"), expectedSessionId: root.worker.child.sessionId });
		root.worker.hooks.onEvent({ type: "agent_settled", aborted: true });
		const result = await waiting.result;
		expect(result.structuredContent.agents).toEqual([expect.objectContaining({ id: "worker", status: "stopped" })]);
		expect(result.content[0].text).toContain("<agent_stopped");
	});

	it("ends at once when a mention was queued before the wait", async () => {
		const root = await rootSession();
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		root.pi.sendMessage.mockClear();
		root.worker.config.scope.uplink.post("@parent need a decision");

		const result = await runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx).result;
		expect(result.structuredContent).toMatchObject({ interrupted: true, agents: [expect.objectContaining({ id: "worker", status: "running" })] });
		expect(result.content[0].text).toMatch(/before this wait began/);

		expect(root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx)).toEqual({ continue: true });
		expect(noticesContaining(root.pi, "need a decision")).toEqual([[expect.anything(), { triggerTurn: false }]]);
	});

	it("ignores unmentioned posts and reports current child states when the parent is mentioned", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "scout", task: "inspect" }] }, root.ctx);
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		root.pi.sendMessage.mockClear();
		const waiting = runTool(root.tools, "wait", { agents: ["worker", "scout"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		root.worker.hooks.onEvent({ type: "agent_settled" });
		await execute(root.tools, "board_post", { message: "@worker continue" }, root.ctx);
		const scout: BoardPort = managed.created[1].config.scope.uplink;
		scout.post("working on it");
		await expectPending(waiting.result);
		scout.post("@parent update");

		const result = await waiting.result;
		expect(result.structuredContent).toMatchObject({ interrupted: true, agents: [
			expect.objectContaining({ id: "worker", status: "running" }),
			expect.objectContaining({ id: "scout", status: "running" }),
		] });
		expect(result.content[0].text).toContain("Wait interrupted");
		expect(result.details.subagent).toMatchObject({ kind: "await", data: { result: { interrupted: true } } });

		await root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx);
		expect(noticesContaining(root.pi, "update")).toEqual([[expect.objectContaining({ content: expect.stringContaining("<board_post") }), { triggerTurn: false }]]);
	});

	it("leaves a completion outside the wait as a notice for after the wait", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "scout", task: "inspect" }] }, root.ctx);
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		root.pi.sendMessage.mockClear();
		const waiting = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		settleChild(managed.created[1], "scout answer");
		expect(root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx)).toBeUndefined();
		settleChild(root.worker, "worker answer");

		const result = await waiting.result;
		expect(result.content[0].text).not.toContain("scout answer");
		committedEntries.push({ type: "message", message: { role: "toolResult", toolName: "wait", isError: false, content: result.content, details: result.details } });
		await root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx);
		expect(noticesContaining(root.pi, "scout answer")).toHaveLength(1);
		expect(noticesContaining(root.pi, "worker answer")).toEqual([]);
	});

	it("waits for a new run when a child becomes active before its agent_start event", async () => {
		const root = await rootSession();
		root.worker.hooks.onEvent({ type: "agent_settled" });
		root.worker.hooks.onEvent({ type: "tool_execution_start", toolName: "read", args: {} });
		const waiting = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		await expectPending(waiting.result);

		root.worker.hooks.onEvent({ type: "agent_start" });
		root.worker.hooks.onEvent({ type: "agent_settled" });
		expect((await waiting.result).structuredContent.agents).toEqual([expect.objectContaining({ id: "worker", status: "idle" })]);
	});

	it("waits for a mentioned idle child before its next agent_start", async () => {
		const root = await rootSession();
		const child = await childSession(root.worker);
		const first = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(first.updates.length).toBeGreaterThan(0));
		root.worker.hooks.onEvent({ type: "agent_settled" });
		await first.result;

		await execute(root.tools, "board_post", { message: "@worker continue" }, root.ctx);
		await tick();
		expect(child.pi.sendMessage.mock.calls.some(([message]) => message.content.includes("continue"))).toBe(true);
		const status = await execute(root.tools, "check_status", { agent: "worker" }, root.ctx);
		expect(status.structuredContent.agents).toContainEqual(expect.objectContaining({ id: "worker", state: "running" }));

		const waiting = runTool(root.tools, "wait", { agents: ["worker"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		await expectPending(waiting.result);
		root.worker.hooks.onEvent({ type: "agent_start" });
		root.worker.hooks.onEvent({ type: "agent_settled" });
		expect((await waiting.result).structuredContent.agents).toEqual([expect.objectContaining({ id: "worker", status: "idle" })]);
	});

	it("returns every requested status when one child settled before the wait", async () => {
		const root = await rootSession();
		await execute(root.tools, "subagent", { agents: [{ id: "scout", task: "inspect" }] }, root.ctx);
		settleChild(root.worker, "worker done");
		const waiting = runTool(root.tools, "wait", { agents: ["worker", "scout"] }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		settleChild(managed.created[1], "scout done");

		const result = await waiting.result;
		expect(result.structuredContent.agents.map((agent: any) => agent.id)).toEqual(["worker", "scout"]);
	});
});

describe("tool cards", () => {
	it("streams the delegation card through onUpdate and returns the settled card", async () => {
		const root = await rootSession();
		const spawning = runTool(root.tools, "subagent", { agents: [{ id: "scout", task: "look" }] }, root.ctx);
		const result = await spawning.result;
		expect(result.structuredContent.agents[0]).not.toHaveProperty("channels");

		expect(spawning.updates[0].details.subagent).toMatchObject({
			kind: "delegation",
			state: "active",
			data: { parameters: { agents: [{ id: "scout", task: "look" }], fork: false }, result: { children: [expect.objectContaining({ path: ["scout"], task: "look" })] } },
		});
		expect(result.details.subagent).toMatchObject({
			kind: "delegation",
			state: "complete",
			data: { result: { children: [expect.objectContaining({ path: ["scout"], status: "running" })] } },
		});
	});
});

describe("wait for the next notice", () => {
	it.each(["local", "downstream"])("wakes a nested owner on a %s mention and delivers it at the turn boundary", async (board) => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(worker.tools, "subagent", { agents: [{ id: "scout", task: "check" }] }, worker.ctx);
		const scout = await childSession(managed.created[1]);
		await worker.handlers.get("agent_start")?.({ type: "agent_start" }, worker.ctx);
		const wait = execute(worker.tools, "wait", {}, worker.ctx);
		const sender = board === "local" ? root : scout;
		await execute(sender.tools, "board_post", { message: "not a mention" }, sender.ctx);
		await expectPending(wait);

		const message = board === "local" ? "@worker check in" : "@parent check in";
		await execute(sender.tools, "board_post", { message }, sender.ctx);
		await expect(wait).resolves.toMatchObject({ details: { reason: "notice" } });
		expect(subagentNotices(worker.pi)).toEqual([]);
		expect(worker.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, worker.ctx)).toEqual({ continue: true });
		expect(subagentNotices(worker.pi)).toEqual([[expect.objectContaining({
			content: expect.stringContaining(`<board_post board="${board}"`),
		}), { triggerTurn: false }]]);
		expect(subagentNotices(root.pi)).toEqual([]);
		expect(subagentNotices(scout.pi)).toEqual([]);
	});

	it("wakes for a child result without consuming its completion notice", async () => {
		const root = await rootSession();
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		const waiting = execute(root.tools, "wait", {}, root.ctx);
		await expectPending(waiting);
		settleChild(root.worker, "saved answer");
		await expect(waiting).resolves.toMatchObject({ details: { reason: "notice" } });

		await root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx);
		expect(noticesContaining(root.pi, "saved answer")).toEqual([[expect.objectContaining({
			content: expect.stringContaining("<agent_idle"),
		}), { triggerTurn: false }]]);
	});

	it("cancels a wait and still reports an already queued mention on the next wait", async () => {
		const root = await rootSession();
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		const controller = new AbortController();
		const waiting = runTool(root.tools, "wait", {}, root.ctx, { signal: controller.signal });
		await expectPending(waiting.result);
		controller.abort();
		await expect(waiting.result).rejects.toThrow(/abort|cancel/i);

		root.worker.config.scope.uplink.post("@parent go ahead");
		await expect(execute(root.tools, "wait", {}, root.ctx)).resolves.toMatchObject({ details: { reason: "notice" } });
		await root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx);
		expect(noticesContaining(root.pi, "go ahead")).toHaveLength(1);
	});

	it("stays asleep without a timeout until a mention arrives", async () => {
		const root = await rootSession();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const waiting = execute(root.tools, "wait", {}, root.ctx);
			await vi.advanceTimersByTimeAsync(3_600_000);
			await expectPending(waiting);
			root.worker.config.scope.uplink.post("@parent ready");
			await expect(waiting).resolves.toMatchObject({ details: { reason: "notice" } });
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["stop", "teardown"])("releases a root board wait when a user %s leaves no working child", async (action) => {
		const root = await rootSession();
		const waiting = execute(root.tools, "wait", {}, root.ctx);
		await expectPending(waiting);
		if (action === "stop") {
			await root.provider.stop({ ...root.ref("worker"), expectedSessionId: root.worker.child.sessionId });
			root.worker.hooks.onEvent({ type: "agent_settled", aborted: true });
		} else {
			await root.provider.teardown(root.ref("worker"));
		}
		await expect(waiting).resolves.toMatchObject({ details: { reason: "stalled" } });
		expect(noticesContaining(root.pi, "<agent_idle")).toEqual([]);
	});

	it("refuses a root wait with idle children but still delivers a queued answer first", async () => {
		const root = await rootSession();
		await root.handlers.get("agent_start")?.({ type: "agent_start" }, root.ctx);
		settleChild(root.worker, "done");
		await expect(execute(root.tools, "wait", {}, root.ctx)).resolves.toMatchObject({ details: { reason: "notice" } });
		await root.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, root.ctx);
		expect(noticesContaining(root.pi, "done")).toHaveLength(1);
		await expect(execute(root.tools, "wait", {}, root.ctx)).resolves.toMatchObject({
			isError: true, content: [{ text: expect.stringMatching(/cannot wait/i) }],
		});
	});

	it("wakes a waiting root only when the child actually parks, not when it finds a queued mention", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await worker.handlers.get("agent_start")?.({ type: "agent_start" }, worker.ctx);
		await execute(root.tools, "board_post", { message: "@worker check this" }, root.ctx);
		const waiting = execute(root.tools, "wait", {}, root.ctx);
		await expectPending(waiting);
		await expect(execute(worker.tools, "wait", {}, worker.ctx)).resolves.toMatchObject({ details: { reason: "notice" } });
		await worker.handlers.get("turn_end")?.({ type: "turn_end", outcome: "continue" }, worker.ctx);
		await expectPending(waiting);

		const parked = execute(worker.tools, "wait", {}, worker.ctx);
		await expect(waiting).resolves.toMatchObject({ details: { reason: "stalled" } });
		await expect(execute(root.tools, "wait", {}, root.ctx)).resolves.toMatchObject({ isError: true });
		expect(subagentNotices(root.pi)).toEqual([]);
		await execute(root.tools, "board_post", { message: "@worker continue" }, root.ctx);
		await expect(parked).resolves.toMatchObject({ details: { reason: "notice" } });
	});

	it("wakes only the closest waiting coordinator, then its parent if it chooses to wait again", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(worker.tools, "subagent", { agents: [{ id: "scout", task: "check" }] }, worker.ctx);
		const scout = await childSession(managed.created[1]);
		const rootWait = execute(root.tools, "wait", { agents: "all" }, root.ctx);
		await expectPending(rootWait);
		const workerWait = execute(worker.tools, "wait", {}, worker.ctx);
		await expectPending(workerWait);
		await expectPending(rootWait);

		const scoutWait = execute(scout.tools, "wait", {}, scout.ctx);
		await expect(workerWait).resolves.toMatchObject({
			details: { reason: "stalled" }, content: [{ text: expect.stringMatching(/deadlock/i) }],
		});
		await expectPending(rootWait);
		await expectPending(scoutWait);
		const secondWait = execute(worker.tools, "wait", {}, worker.ctx);
		await expect(rootWait).resolves.toMatchObject({
			structuredContent: { interrupted: true, error: expect.stringMatching(/deadlock/i), agents: [{ id: "worker", status: "waiting" }] },
		});
		await expectPending(secondWait);
		await expect(execute(root.tools, "wait", { agents: "all" }, root.ctx)).resolves.toMatchObject({
			structuredContent: { interrupted: true, error: expect.stringMatching(/cannot wait/i) },
		});
		await execute(root.tools, "board_post", { message: "@worker resume" }, root.ctx);
		await secondWait;
		await execute(worker.tools, "board_post", { board: "downstream", message: "@scout resume" }, worker.ctx);
		await scoutWait;
	});

	it("checks a local subtree even with unrelated work running and counts active grandchildren", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(root.tools, "subagent", { agents: [{ id: "peer", task: "unrelated" }] }, root.ctx);
		await execute(worker.tools, "subagent", { agents: [{ id: "scout", task: "check" }] }, worker.ctx);
		const scout = await childSession(managed.created[2]);
		const workerWait = execute(worker.tools, "wait", { agents: "all" }, worker.ctx);
		await expectPending(workerWait);
		const rootWait = execute(root.tools, "wait", {}, root.ctx);
		await expectPending(rootWait);
		const scoutWait = execute(scout.tools, "wait", {}, scout.ctx);
		await expect(workerWait).resolves.toMatchObject({ structuredContent: { interrupted: true, error: expect.stringMatching(/deadlock/i) } });
		const secondWait = execute(worker.tools, "wait", {}, worker.ctx);
		await expectPending(secondWait);
		await expectPending(rootWait);
		settleChild(managed.created[1], "peer finished");
		await expect(rootWait).resolves.toMatchObject({ details: { reason: "notice" } });
		await execute(root.tools, "board_post", { message: "@worker resume" }, root.ctx);
		await secondWait;
		await execute(worker.tools, "board_post", { board: "downstream", message: "@scout resume" }, worker.ctx);
		await scoutWait;
	});

	it("interrupts a partial await when the last working sibling finishes, preserving its result", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(root.tools, "subagent", { agents: [{ id: "peer", task: "check" }] }, root.ctx);
		const waiting = execute(root.tools, "wait", { agents: "all" }, root.ctx);
		await expectPending(waiting);
		const workerWait = execute(worker.tools, "wait", {}, worker.ctx);
		await expectPending(workerWait);
		await expectPending(waiting);
		settleChild(managed.created[1], "verified");
		const result = await waiting;
		expect(result.structuredContent).toMatchObject({
			interrupted: true, error: expect.stringMatching(/deadlock/i),
			agents: [{ id: "worker", status: "waiting" }, { id: "peer", status: "idle", output: "verified" }],
		});
		expect(result.content[0].text).not.toContain("message reached you");
		await execute(root.tools, "board_post", { message: "@worker resume" }, root.ctx);
		await workerWait;
	});
});

describe("presentation provider", () => {
	it("publishes membership and posts, and routes human mentions on the selected board", async () => {
		const root = await rootSession();
		const boards: SubagentBoards = root.provider.boards;
		const events: SubagentBoardEvent[] = [];
		const unsubscribe = boards.subscribe((event) => events.push(event));
		const top = boards.list().find((board) => board.parentPath.length === 0)!;
		expect(top).toMatchObject({ latest: 1, members: ["parent", "worker"] });
		expect(root.provider.snapshot().nodes[0].channels).toEqual([]);

		const worker = await childSession(root.worker);
		await execute(worker.tools, "subagent", { agents: [{ id: "scout", task: "check below" }] }, worker.ctx);
		const scout = await childSession(managed.created[1]);
		expect(events).toContainEqual({ kind: "changed" });
		const nested = boards.list().find((board) => key(board.parentPath) === key(["worker"]))!;
		expect(nested).toMatchObject({ latest: 1, members: ["parent", "scout"] });
		expect(nested.boardId).not.toBe(top.boardId);

		const boardId = nested.boardId;
		const post = await boards.post({ boardId, message: "@all please check" });
		await tick();
		expect(post).toMatchObject({
			boardId, sequence: 2, author: "user", kind: "post", mentions: ["parent", "scout"], message: "@all please check",
		});
		expect(events.filter((event) => event.kind === "post")).toMatchObject([
			{ post: { boardId, sequence: 1, kind: "assignment" } },
			{ post },
		]);
		expect(noticesContaining(worker.pi, "please check")).toHaveLength(1);
		expect(noticesContaining(scout.pi, "please check")).toHaveLength(1);
		expect(subagentNotices(root.pi)).toEqual([]);
		expect(boards.read({ boardId: top.boardId })).toMatchObject([{ kind: "assignment", mentions: ["worker"] }]);
		expect(boards.read({ boardId, limit: 1 })).toEqual([post]);
		expect(boards.read({ boardId, before: post.sequence })).toMatchObject([{ sequence: 1, kind: "assignment" }]);

		unsubscribe();
		const count = events.length;
		await boards.post({ boardId, message: "after unsubscribe" });
		expect(events).toHaveLength(count);
	});

	it("rejects oversize and out-of-team posts without delivering or recording them", async () => {
		const root = await rootSession();
		const worker = await childSession(root.worker);
		await execute(worker.tools, "subagent", { agents: [{ id: "scout", task: "check below" }] }, worker.ctx);
		const boards: SubagentBoards = root.provider.boards;
		const { boardId } = boards.list().find((board) => board.parentPath.length === 0)!;
		await expect(boards.post({ boardId, message: "@worker @scout cross-team" })).rejects.toThrow(/scout/);
		await expect(execute(root.tools, "board_post", { message: "@worker @scout cross-team" }, root.ctx))
			.rejects.toThrow(/scout/);
		await expect(boards.post({ boardId, message: "a".repeat(8001) })).rejects.toThrow();
		expect(boards.read({ boardId })).toHaveLength(1);
		expect(subagentNotices(worker.pi)).toEqual([]);
	});

	it("registers one provider for the session lifetime and withdraws it at shutdown", async () => {
		const root = await rootSession();
		await execute(root.tools, "teardown", { agent: "worker" }, root.ctx);
		await execute(root.tools, "subagent", { agents: [{ id: "worker", task: "again" }] }, root.ctx);
		root.bus.emit(SUBAGENT_PROVIDER_REQUEST, {});

		expect(new Set(root.bus.responses.map((response) => response.provider))).toEqual(new Set([root.provider]));
		expect(root.provider.snapshot().ready).toBe(true);
		await root.handlers.get("session_shutdown")?.({}, root.ctx);
		expect(root.bus.responses.at(-1)).toEqual({ provider: undefined });
	});

	it("seeds briefs for pre-board children before publishing ready", async () => {
		const rootSessionFile = path.join(tmpRoot!, "root.jsonl");
		const workerSessionFile = path.join(tmpRoot!, "root.subagents", "sessions", "worker.jsonl");
		fs.mkdirSync(path.dirname(workerSessionFile), { recursive: true });
		fs.writeFileSync(rootSessionFile, "");
		fs.writeFileSync(workerSessionFile, "");
		appendAgentAdded(ensurePersistence(rootSessionFile), {
			id: "worker", kind: "agent", task: "restore worker", channels: ["obsolete"], sessionFile: workerSessionFile, sessionId: "worker-session",
		});
		const root = makePi();
		const bus = makeEventBus();
		(root.pi as any).events = bus;
		await createSubagentsExtension({ kind: "root" })(root.pi as any);
		await root.handlers.get("session_start")?.({ reason: "resume" }, makeContext(rootSessionFile));
		await vi.waitFor(() => expect(bus.topology.map((event) => event.kind)).toContain("ready"));

		const kinds = bus.topology.map((event) => event.kind);
		expect(kinds.filter((kind) => kind === "ready")).toHaveLength(1);
		expect(kinds.indexOf("node_added")).toBeLessThan(kinds.indexOf("ready"));
		const provider = bus.responses.at(-1)?.provider;
		expect(provider.snapshot()).toMatchObject({ ready: true, nodes: [expect.objectContaining({ path: ["worker"] })] });
		const [team] = provider.boards.list();
		expect(team.members).toEqual(["parent", "worker"]);
		expect(provider.boards.read(team)).toMatchObject([{ kind: "assignment", mentions: ["worker"], message: "restore worker" }]);
	});

	it("publishes the full command and then the full single-line answer as the child's activity", async () => {
		const root = await rootSession();
		const worker = () => root.provider.snapshot().nodes.find((candidate: any) => key(candidate.path) === key(["worker"]));
		const command = "agent-browser --session alice-theme-1205 screenshot /tmp/theme.png";
		root.worker.hooks.onEvent({ type: "tool_execution_start", toolName: "bash", args: { command } });
		expect(worker().activity).toBe(`bash(${command})`);

		const answer = "Checked all theme variants. ".repeat(10).trim();
		settleChild(root.worker, `${answer}\nNo differences found.`);
		const node = worker();
		expect(node.state).toBe("idle");
		expect(node.activity).toBe(`${answer} No differences found.`);
		expect(node.lastOutput).toBeUndefined();
	});
});

describe("root orchestration integration", () => {
	it("keeps the session manager and board history across empty teardown and respawn", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const firstContext = makeContext(parentSessionFile, {
			model: { provider: "astra", id: "first" },
			modelRegistry: { getAvailable: () => [{ provider: "astra", id: "first" }] },
		});
		await startSession(handlers, firstContext);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "first run" }],
		}, firstContext);
		await execute(tools, "teardown", { agent: "worker" }, firstContext);

		const secondContext = makeContext(parentSessionFile, {
			model: { provider: "astra", id: "second" },
			modelRegistry: { getAvailable: () => [{ provider: "astra", id: "second" }] },
		});
		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "second run" }],
		}, secondContext);

		expect(managed.created.map((entry) => entry.config.modelRef)).toEqual([
			"astra/first",
			"astra/second",
		]);
		const first: BoardPort = managed.created[0].config.scope.uplink;
		const second: BoardPort = managed.created[1].config.scope.uplink;
		expect(() => first.post("stale post")).toThrow();
		expect(() => first.read({})).toThrow();
		const posts: BoardPost[] = [];
		second.subscribe((post) => posts.push(post));
		await execute(tools, "board_post", { message: "@worker route after empty teardown" }, secondContext);
		expect(posts).toMatchObject([{ message: "@worker route after empty teardown", sequence: 3 }]);
		expect(second.read({}).posts).toMatchObject([
			{ kind: "assignment", message: "first run" },
			{ kind: "assignment", message: "second run" },
			posts[0],
		]);
		await expect(execute(tools, "check_status", { agent: "worker" }, secondContext))
			.resolves.toMatchObject({ content: [{ text: expect.stringContaining("State: running") }] });
	});

	it("publishes only committed members and assignments after a failed staged spawn", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		let failFirst = true;
		managed.setOnCreate(async ({ config }) => {
			if (failFirst && config.path.at(-1) === "failed") {throw new Error("construction failed");}
		});
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await expect(execute(tools, "subagent", {
			agents: [{ id: "staged", task: "never visible" }, { id: "failed", task: "fail" }],
		}, ctx)).rejects.toThrow("construction failed");
		failFirst = false;
		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "succeed" }],
		}, ctx);

		const page = await execute(tools, "board_read", {}, ctx);
		expect(page.structuredContent).toMatchObject({
			members: ["parent", "worker"],
			posts: [{ sequence: 1, kind: "assignment", message: "succeed" }],
		});
		await expect(execute(tools, "board_post", { message: "@worker route after rollback" }, ctx))
			.resolves.toMatchObject({ structuredContent: { post: { mentions: ["worker"] } } });
	});

	it("uses one session-start model catalog for fmodel completions", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		let available = [{ provider: "first", id: "model", contextWindow: 10_000 }];
		const { pi, handlers, commands } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile, { modelRegistry: { getAvailable: () => available } });
		await startSession(handlers, ctx);

		available = [{ provider: "second", id: "model", contextWindow: 20_000 }];
		const completions = commands.get("fmodel").getArgumentCompletions;
		expect(completions("first/")).toEqual([{ value: "first/model", label: "first/model" }]);
		expect(completions("second/")).toBeNull();
	});

	it("keeps root status and run errors in the registry snapshot", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);
		await execute(tools, "subagent", { agents: [{ id: "worker", task: "inspect" }] }, ctx);
		const registry = managed.created[0].config.scope.registry as AgentSessionRegistry;

		await handlers.get("agent_start")?.({ type: "agent_start" }, ctx);
		expect(registry.getSnapshot([])?.operational.state).toBe("running");
		await handlers.get("agent_end")?.({
			type: "agent_end",
			willRetry: false,
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "root failed" }],
		}, ctx);
		await handlers.get("agent_settled")?.({ type: "agent_settled" }, ctx);

		expect(registry.getSnapshot([])?.operational).toMatchObject({ state: "errored", lastError: "root failed" });
		await handlers.get("agent_start")?.({ type: "agent_start" }, ctx);
		expect(registry.getSnapshot([])?.operational).toMatchObject({ state: "running", lastError: undefined });
	});

	it("deduplicates tier warnings in the session turn owner", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		fs.mkdirSync(path.join(tmpRoot!, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(tmpRoot!, ".pi", "model-tiers.json"), JSON.stringify({ cheap: "missing/model" }));
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [
				{ id: "first", task: "one", model: "cheap" },
				{ id: "second", task: "two", model: "cheap" },
			],
		}, ctx);

		const warnings = (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls
			.filter(([, type]) => type === "warning");
		expect(warnings).toHaveLength(1);
	});

	it("keeps a concurrent spawn on the board when the last-child teardown finishes first", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "old", task: "remove me" }],
		}, ctx);

		// The TUI widget import suspends this command after it has obtained the
		// per-session manager. Teardown wins that gap, which used to clear the
		// extension's manager slot before this spawn committed to the registry.
		const racingSpawn = execute(tools, "subagent", {
			agents: [{ id: "new", task: "survive the race" }],
		}, ctx);
		await execute(tools, "teardown", { agent: "old" }, ctx);
		await racingSpawn;

		await expect(execute(tools, "board_post", { message: "@new still reachable" }, ctx))
			.resolves.toMatchObject({ structuredContent: { post: { mentions: ["new"] } } });
		const board = await execute(tools, "board_read", {}, ctx);
		expect(board.structuredContent.members).toEqual(["parent", "new"]);
		await expect(execute(tools, "check_status", { agent: "new" }, ctx))
			.resolves.toMatchObject({ content: [{ text: expect.stringContaining("State: running") }] });
	});

	it("keeps the registry presentation subscription until session shutdown, not empty teardown", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const unsubscribe = vi.fn();
		vi.spyOn(AgentSessionRegistry.prototype, "subscribe").mockReturnValue(unsubscribe);
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "temporary" }],
		}, ctx);
		await execute(tools, "teardown", { agent: "worker" }, ctx);
		expect(unsubscribe).not.toHaveBeenCalled();

		await handlers.get("session_shutdown")?.({}, ctx);
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("does not reuse skill paths from a removed id when the session still has other children", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		fs.mkdirSync(path.join(tmpRoot!, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(tmpRoot!, ".pi", "agents", "skilled.md"),
			`---\nname: skilled\ndescription: Has skills\nskills: debugging\n---\nWork.`,
		);
		const { pi, tools, handlers } = makePi();
		pi.getCommands.mockReturnValue([
			{
				name: "skill:debugging",
				source: "skill",
				sourceInfo: { path: "/skills/debugging/SKILL.md", source: "local", scope: "user", origin: "top-level" },
			},
		]);
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [
				{ id: "worker", agent: "skilled", task: "use skills" },
				{ id: "peer", task: "stay alive" },
			],
		}, ctx);
		await execute(tools, "teardown", { agent: "worker" }, ctx);
		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "no skills" }],
		}, ctx);

		expect(managed.created[0].config.skillPaths).toEqual(["/skills/debugging/SKILL.md"]);
		expect(managed.created[2].config.skillPaths).toEqual([]);
	});

	it("owns SDK-native children, projects lifecycle/status updates, and records replacement metadata", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "inspect" }],
		}, ctx);
		expect(managed.createManagedChildSession).toHaveBeenCalledTimes(1);
		const created = managed.created[0];
		expect(created.config).toMatchObject({
			path: ["worker"],
			target: { kind: "new" },
			toolPolicy: { allowedTools: undefined, excludeTools: ["ask_user"] },
			scope: {
				kind: "child",
				registry: expect.anything(),
				path: ["worker"],
				identity: { id: "worker", task: "inspect" },
			},
		});
		expect(ctx.ui.setWidget).toHaveBeenCalled();

		created.hooks.onEvent({ type: "agent_start" });
		const runningStatus = await execute(tools, "check_status", { agent: "worker" }, ctx);
		expect(runningStatus.content[0].text).toMatch(/running/i);
		expect(runningStatus.content[0].text).not.toMatch(/failed/i);
		created.hooks.onEvent({
			type: "message_end",
			message: {
				role: "assistant",
				model: "provider/model",
				thinkingLevel: "high",
				usage: { input: 10, output: 4, cacheRead: 2, cacheWrite: 0, cost: { total: 0.01 } },
				content: [{ type: "text", text: "finished" }],
			},
		});
		created.hooks.onEvent({ type: "agent_end", willRetry: false, messages: [] });
		expect(pi.sendMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				content: expect.stringContaining("<agent_idle"),
			}),
			{ triggerTurn: true },
		);
		created.hooks.onEvent({ type: "agent_settled" });

		const status = await execute(tools, "check_status", { agent: "worker" }, ctx);
		expect(status.content[0].text).toContain("worker");
		expect(status.content[0].text).toMatch(/idle/i);
		expect(status.content[0].text).toContain("Model: provider/model:high");
		expect(status.content[0].text).toContain("finished");
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				content: expect.stringContaining("<agent_idle"),
			}),
			{ triggerTurn: true },
		);

		created.hooks.onSessionChanged({
			sessionId: "replacement-session",
			sessionFile: path.join(tmpRoot!, "replacement.jsonl"),
			cwd: tmpRoot!,
		});
		const lifecycleLog = fs.readFileSync(path.join(tmpRoot!, "parent.subagents", "agents.jsonl"), "utf8");
		expect(lifecycleLog.match(/"type":"agent_added"/g)).toHaveLength(2);
		expect(lifecycleLog).toContain("replacement-session");

		await execute(tools, "subagent", {
			agents: [{ id: "peer", task: "coordinate" }],
		}, ctx);
		expect(managed.createManagedChildSession).toHaveBeenCalledTimes(2);
		expect(managed.created[1].config.scope.identity).toEqual({ id: "peer", task: "coordinate" });
		expect(managed.created[1].config.scope.uplink.read({}).members).toEqual(["parent", "worker", "peer"]);

		await execute(tools, "interrupt", { agent: "worker" }, ctx);
		expect(created.child.abort).toHaveBeenCalledTimes(1);
	});

	it("preserves the teardown usage summary without charging it again", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "inspect" }],
		}, ctx);
		const worker = managed.created[0];
		worker.hooks.onEvent({
			type: "message_end",
			message: {
				role: "assistant",
				model: "provider/model",
				usage: {
					input: 10,
					output: 4,
					cacheRead: 2,
					cacheWrite: 0,
					cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
				},
				content: [{ type: "text", text: "finished" }],
			},
		});
		// Only the enclosing tool result contributes usage to the summary.
		worker.hooks.onEvent({
			type: "tool_execution_end",
			toolCallId: "nested-call",
			parentToolCallId: "outer-call",
			toolName: "classify",
			result: {
				content: [{ type: "text", text: "nested" }],
				usage: {
					input: 100,
					output: 100,
					cacheRead: 100,
					cacheWrite: 100,
					totalTokens: 400,
					cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
				},
			},
			isError: false,
		});
		worker.hooks.onEvent({
			type: "tool_execution_end",
			toolCallId: "outer-call",
			toolName: "codemode",
			result: {
				content: [{ type: "text", text: "removed" }],
				usage: {
					input: 3,
					output: 1,
					cacheRead: 4,
					cacheWrite: 0,
					totalTokens: 8,
					cost: { input: 0.005, output: 0.006, cacheRead: 0.007, cacheWrite: 0.008, total: 0.02 },
				},
			},
			isError: false,
		});

		const result = await execute(tools, "teardown", { agent: "worker" }, ctx);
		expect(result.usage).toBeUndefined();
		expect(result.structuredContent.agents[0].usage).toMatchObject({ input: 13, output: 5, cacheRead: 6 });
		expect(result.structuredContent.agents[0].usage.cost).toBeCloseTo(0.03);
	});

	it("repairs a stale errored state when assistant usage proves the run continued", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "inspect" }],
		}, ctx);
		const worker = managed.created[0];

		worker.hooks.onEvent({ type: "agent_end", willRetry: false, messages: [{
			role: "assistant",
			stopReason: "error",
			errorMessage: "stale setup error",
		}] });
		worker.hooks.onEvent({ type: "agent_settled" });
		expect(worker.config.scope.registry.getSnapshot(["worker"]).operational.state).toBe("errored");

		// A tool event is already authoritative evidence that the child is active,
		// even before the next assistant usage update arrives.
		worker.hooks.onEvent({
			type: "tool_execution_start",
			toolName: "read",
			args: { path: "src/index.ts" },
		});
		expect(worker.config.scope.registry.getSnapshot(["worker"]).operational.state).toBe("running");

		// The provider nevertheless produced an assistant message. Usage is live
		// evidence that this child is running, so the widget must not stay red.
		worker.hooks.onEvent({
			type: "message_end",
			message: {
				role: "assistant",
				model: "provider/model",
				usage: { input: 20, output: 6, cacheRead: 4, cacheWrite: 0, cost: { total: 0.02 } },
				content: [{ type: "text", text: "still working" }],
			},
		});
		const running = await execute(tools, "check_status", { agent: "worker" }, ctx);
		expect(running.content[0].text).toMatch(/State: running/i);
		expect(worker.config.scope.registry.getSnapshot(["worker"]).operational.usage.input).toBe(20);

		worker.hooks.onEvent({ type: "agent_end", willRetry: false, messages: [] });
		worker.hooks.onEvent({ type: "agent_settled" });
		const idle = await execute(tools, "check_status", { agent: "worker" }, ctx);
		expect(idle.content[0].text).toMatch(/State: idle/i);
	});

	it("preserves the active marker when a fork directive follows a resumed run", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		managed.setOnCreate(async ({ config, hooks }) => {
			if (config.target.kind === "fork") {hooks.onEvent({ type: "agent_start" });}
		});
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "fork", { id: "clone", task: "continue the source work" }, ctx);
		const status = await execute(tools, "check_status", { agent: "clone" }, ctx);
		expect(status.content[0].text).toMatch(/State: running/i);
	});

	it("recursively restores a persisted child subtree after the root session resumes", async () => {
		const rootSessionFile = path.join(tmpRoot!, "root.jsonl");
		const workerSessionFile = path.join(tmpRoot!, "root.subagents", "sessions", "worker.jsonl");
		const scoutSessionFile = path.join(tmpRoot!, "root.subagents", "sessions", "worker.subagents", "sessions", "scout.jsonl");
		const probeSessionFile = path.join(
			tmpRoot!,
			"root.subagents",
			"sessions",
			"worker.subagents",
			"sessions",
			"scout.subagents",
			"sessions",
			"probe.jsonl",
		);
		fs.mkdirSync(path.dirname(probeSessionFile), { recursive: true });
		fs.writeFileSync(rootSessionFile, "");
		fs.writeFileSync(workerSessionFile, "");
		fs.writeFileSync(scoutSessionFile, "");
		fs.writeFileSync(probeSessionFile, "");

		appendAgentAdded(ensurePersistence(rootSessionFile), {
			id: "worker",
			kind: "agent",
			task: "restore worker",
			sessionFile: workerSessionFile,
			sessionId: "worker-session",
		});
		appendAgentAdded(ensurePersistence(workerSessionFile), {
			id: "scout",
			kind: "agent",
			task: "restore scout",
			sessionFile: scoutSessionFile,
			sessionId: "scout-session",
		});
		appendAgentAdded(ensurePersistence(scoutSessionFile), {
			id: "probe",
			kind: "agent",
			task: "restore probe",
			sessionFile: probeSessionFile,
			sessionId: "probe-session",
		});

		managed.setOnCreate(async ({ config }) => {
			if (config.target.kind !== "resume") {return;}
			const child = makePi();
			await createSubagentsExtension(config.scope)(child.pi as any);
			await child.handlers.get("session_start")?.(
				{ reason: "resume" },
				makeContext(config.target.sessionFile),
			);
		});

		const root = makePi();
		await createSubagentsExtension({ kind: "root" })(root.pi as any);
		await root.handlers.get("session_start")?.({ reason: "resume" }, makeContext(rootSessionFile));

		await vi.waitFor(() => expect(managed.created).toHaveLength(3));
		const workerScope = managed.created[0].config.scope as SubagentScope;
		expect(workerScope.registry.listDescendants([]).map((node) => node.path)).toEqual([
			["worker"],
			["worker", "scout"],
			["worker", "scout", "probe"],
		]);
	});

	it("seeds a restored idle child's activity from its last assistant text", async () => {
		const rootSessionFile = path.join(tmpRoot!, "root.jsonl");
		const workerSessionFile = path.join(tmpRoot!, "root.subagents", "sessions", "worker.jsonl");
		fs.mkdirSync(path.dirname(workerSessionFile), { recursive: true });
		fs.writeFileSync(rootSessionFile, "");
		fs.writeFileSync(workerSessionFile, JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				model: "provider/model",
				content: [{ type: "text", text: "restored answer\nsecond line" }],
				usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
			},
		}));
		appendAgentAdded(ensurePersistence(rootSessionFile), {
			id: "worker",
			kind: "agent",
			task: "restore worker",
			sessionFile: workerSessionFile,
			sessionId: "worker-session",
		});

		const root = makePi();
		let provider: any;
		const listeners = new Map<string, Set<(data: any) => void>>();
		(root.pi as any).events = {
			on(name: string, listener: (data: any) => void) {
				const group = listeners.get(name) ?? new Set();
				group.add(listener);
				listeners.set(name, group);
				return () => group.delete(listener);
			},
			emit(name: string, data: any) {
				if (name === "pimote:subagents:response") {provider = data.provider;}
				for (const listener of listeners.get(name) ?? []) {listener(data);}
			},
		};
		await createSubagentsExtension({ kind: "root" })(root.pi as any);
		await root.handlers.get("session_start")?.({ reason: "resume" }, makeContext(rootSessionFile));
		await vi.waitFor(() => expect(managed.created).toHaveLength(1));

		const node = provider.snapshot().nodes.find((candidate: any) => JSON.stringify(candidate.path) === JSON.stringify(["worker"]));
		expect(node.state).toBe("idle");
		expect(node.activity).toBe("restored answer second line");
		expect(node.lastOutput).toBeUndefined();
	});

	it("does not interrupt a later await with a mention already delivered to the parent", async () => {
		const root = await rootSession();
		const child = await childSession(root.worker);
		child.uplink.post("@parent which approach should I take?");
		await tick();
		expect(noticesContaining(root.pi, "which approach")).toHaveLength(1);

		const waiting = runTool(root.tools, "wait", { agents: "all" }, root.ctx);
		await vi.waitFor(() => expect(waiting.updates.length).toBeGreaterThan(0));
		await expectPending(waiting.result);
		settleChild(root.worker, "completed");
		const result = await waiting.result;
		expect(result.structuredContent.agents).toMatchObject([{ id: "worker", status: "idle", output: "completed" }]);
	});

	it("isolates boards and listeners across roots with identical member names", async () => {
		const firstParentSessionFile = path.join(tmpRoot!, "first-parent.jsonl");
		const secondParentSessionFile = path.join(tmpRoot!, "second-parent.jsonl");
		fs.writeFileSync(firstParentSessionFile, "");
		fs.writeFileSync(secondParentSessionFile, "");
		const first = makePi();
		const second = makePi();
		await createSubagentsExtension({ kind: "root" })(first.pi as any);
		await createSubagentsExtension({ kind: "root" })(second.pi as any);
		await startSession(first.handlers, makeContext(firstParentSessionFile));
		await startSession(second.handlers, makeContext(secondParentSessionFile));

		await execute(first.tools, "subagent", {
			agents: [{ id: "worker", task: "work in the first root" }],
		}, makeContext(firstParentSessionFile));
		await execute(second.tools, "subagent", {
			agents: [{ id: "worker", task: "work in the second root" }],
		}, makeContext(secondParentSessionFile));

		expect(managed.created).toHaveLength(2);
		expect(managed.created[0].config.path).toEqual(["worker"]);
		expect(managed.created[1].config.path).toEqual(["worker"]);
		expect(managed.created[0].config.scope.registry).not.toBe(managed.created[1].config.scope.registry);
		const alpha = await childSession(managed.created[0]);
		const beta = await childSession(managed.created[1]);
		alpha.uplink.post("@parent only the first");
		beta.uplink.post("only the second");
		await tick();
		expect(alpha.uplink.read({}).posts).toMatchObject([
			{ message: "work in the first root" }, { message: "@parent only the first" },
		]);
		expect(beta.uplink.read({}).posts).toMatchObject([
			{ message: "work in the second root" }, { message: "only the second" },
		]);
		expect(noticesContaining(first.pi, "only the first")).toHaveLength(1);
		expect(subagentNotices(second.pi)).toEqual([]);
	});

	it("forks from the parent session with its complete active tool set and thinking level", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		pi.getActiveTools.mockReturnValue(["read", "mcp__external__custom", "ask_user"]);
		pi.getCommands.mockReturnValue([
			{
				name: "skill:debugging",
				source: "skill",
				sourceInfo: { path: "/skills/debugging/SKILL.md", source: "local", scope: "user", origin: "top-level" },
			},
		]);
		pi.getThinkingLevel.mockReturnValue("xhigh");
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "fork", { id: "clone", task: "explore another path" }, ctx);

		expect(managed.createManagedChildSession).toHaveBeenCalledTimes(1);
		expect(managed.created[0].config).toMatchObject({
			path: ["clone"],
			target: {
				kind: "fork",
				sourceSessionFile: parentSessionFile,
				cwd: tmpRoot,
				sessionDir: path.join(tmpRoot!, "parent.subagents", "sessions"),
			},
			thinkingLevel: "xhigh",
			skillPaths: ["/skills/debugging/SKILL.md"],
			scope: {
				kind: "child",
				path: ["clone"],
				identity: { id: "clone", task: "explore another path" },
			},
		});
		const allowedTools = managed.created[0].config.toolPolicy.allowedTools;
		expect(allowedTools).toEqual(["read", "mcp__external__custom", "board_read", "board_post", "wait"]);
		const board = await execute(tools, "board_read", {}, ctx);
		expect(board.structuredContent.posts).toMatchObject([
			{ kind: "assignment", message: "explore another path", mentions: ["clone"] },
		]);
	});

	it("restores a torn-down child without RPC", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "inspect" }],
		}, ctx);
		const first = managed.created[0];
		fs.mkdirSync(path.dirname(first.child.sessionFile), { recursive: true });
		fs.writeFileSync(first.child.sessionFile, "");

		await execute(tools, "teardown", { agent: "worker" }, ctx);
		expect(first.child.dispose).toHaveBeenCalledTimes(1);
		await execute(tools, "resurrect", {
			agents: [{ id: "worker-restored", sessionId: first.child.sessionId, task: "continue" }],
		}, ctx);
		expect(managed.createManagedChildSession).toHaveBeenCalledTimes(2);
		expect(managed.created[1].config).toMatchObject({
			path: ["worker-restored"],
			target: { kind: "resume", sessionFile: first.child.sessionFile },
			// Nothing declared a model, so no override reaches construction and the
			// resumed session keeps the model it last ran on.
			modelRef: undefined,
		});
		const board = await execute(tools, "board_read", {}, ctx);
		expect(board.structuredContent).toMatchObject({
			members: ["parent", "worker-restored"],
			posts: [
				{ kind: "assignment", message: "inspect", mentions: ["worker"] },
				{ kind: "assignment", message: "continue", mentions: ["worker-restored"] },
			],
		});
	});

	it("resets the usage baseline on resurrection before the next teardown", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "inspect" }],
		}, ctx);
		const first = managed.created[0];
		fs.mkdirSync(path.dirname(first.child.sessionFile), { recursive: true });
		// The resumed session contains the usage already reported by the first
		// teardown. Resurrection must not replay it as new work.
		fs.writeFileSync(first.child.sessionFile, JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 10, output: 4, cacheRead: 2, cacheWrite: 0, cost: { total: 0.01 } },
				content: [{ type: "text", text: "old result" }],
			},
		}) + "\n");
		first.hooks.onEvent({
			type: "message_end",
			message: {
				role: "assistant",
				usage: { input: 10, output: 4, cacheRead: 2, cacheWrite: 0, cost: { total: 0.01 } },
				content: [{ type: "text", text: "old result" }],
			},
		});
		const firstTeardown = await execute(tools, "teardown", { agent: "worker" }, ctx);
		expect(firstTeardown.structuredContent.agents[0].usage.cost).toBeCloseTo(0.01);

		await execute(tools, "resurrect", {
			agents: [{
				id: "worker-restored",
				sessionId: first.child.sessionId,
				task: "continue",
			}],
		}, ctx);
		const restored = managed.created[1];
		expect(restored.config.scope.registry.getSnapshot(["worker-restored"]).operational.usage).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			turns: 0,
		});
		restored.hooks.onEvent({
			type: "message_end",
			message: {
				role: "assistant",
				usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0, cost: { total: 0.02 } },
				content: [{ type: "text", text: "new result" }],
			},
		});
		const secondTeardown = await execute(tools, "teardown", { agent: "worker-restored" }, ctx);
		expect(secondTeardown.structuredContent.agents[0].usage).toMatchObject({
			input: 5,
			output: 2,
			cacheRead: 1,
			cost: 0.02,
		});
	});

	it("resurrects onto an explicit model over the persisted one", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile, {
			modelRegistry: {
				getAvailable: () => [
					{ provider: "provider", id: "model" },
					{ provider: "provider", id: "other" },
				],
			},
		});
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "inspect" }],
		}, ctx);
		const first = managed.created[0];
		fs.mkdirSync(path.dirname(first.child.sessionFile), { recursive: true });
		fs.writeFileSync(first.child.sessionFile, "");
		await execute(tools, "teardown", { agent: "worker" }, ctx);

		await execute(tools, "resurrect", {
			agents: [{
				id: "worker-restored",
				sessionId: first.child.sessionId,
				task: "continue",
				model: "provider/other",
			},
			],
		}, ctx);

		expect(managed.created[1].config).toMatchObject({
			target: { kind: "resume", sessionFile: first.child.sessionFile },
			modelRef: "provider/other",
		});
	});

	it("resurrects onto the persona model pin over an explicit model", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const agentsDir = path.join(tmpRoot!, ".pi", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		fs.writeFileSync(path.join(agentsDir, "pinned.md"), [
			"---",
			"name: pinned",
			"description: A persona with its own model pin.",
			"model: provider/pinned",
			"---",
			"",
			"You work as the pinned persona.",
		].join("\n"));
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile, {
			modelRegistry: {
				getAvailable: () => [
					{ provider: "provider", id: "model" },
					{ provider: "provider", id: "pinned" },
					{ provider: "provider", id: "other" },
				],
			},
		});
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", persona: "pinned", task: "inspect" }],
		}, ctx);
		const first = managed.created[0];
		fs.mkdirSync(path.dirname(first.child.sessionFile), { recursive: true });
		fs.writeFileSync(first.child.sessionFile, "");
		await execute(tools, "teardown", { agent: "worker" }, ctx);

		await execute(tools, "resurrect", {
			agents: [{
				id: "worker-restored",
				sessionId: first.child.sessionId,
				task: "continue",
				model: "provider/other",
			},
			],
		}, ctx);

		expect(managed.created[1].config.modelRef).toBe("provider/pinned");
	});

	it("revives an errored child on a later mention but keeps a dead runtime unreachable", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "worker", task: "inspect" }, { id: "doomed", task: "inspect" }],
		}, ctx);
		const worker = managed.created[0];
		const doomed = managed.created[1];

		// A run that errors leaves a live session: errored, not dead.
		worker.hooks.onEvent({ type: "agent_start" });
		worker.hooks.onEvent({
			type: "agent_end",
			willRetry: false,
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "provider returned 401" }],
		});
		worker.hooks.onEvent({ type: "agent_settled" });
		const erroredStatus = await execute(tools, "check_status", { agent: "worker" }, ctx);
		expect(erroredStatus.content[0].text).toMatch(/errored/i);

		const child = await childSession(worker);
		await execute(tools, "board_post", { message: "credentials fixed" }, ctx);
		expect(subagentNotices(child.pi)).toEqual([]);
		const retry = await execute(tools, "board_post", { message: "@worker try again" }, ctx);
		expect(retry.structuredContent.post.mentions).toEqual(["worker"]);
		await tick();
		expect(noticesContaining(child.pi, "try again")).toHaveLength(1);
		worker.hooks.onEvent({ type: "agent_start" });
		const revivedStatus = await execute(tools, "check_status", { agent: "worker" }, ctx);
		expect(revivedStatus.content[0].text).toMatch(/running/i);
		expect(revivedStatus.content[0].text).not.toMatch(/401/);

		// A runtime that shut itself down is genuinely gone and stays unreachable.
		doomed.hooks.onShutdownRequested();
		const deadStatus = await execute(tools, "check_status", { agent: "doomed" }, ctx);
		expect(deadStatus.content[0].text).toMatch(/dead/i);
		await expect(execute(tools, "board_post", { message: "@doomed anyone home" }, ctx)).rejects.toThrow(/doomed/i);
		expect(child.uplink.read({}).members).toEqual(["parent", "worker"]);
	});

	it("inherits the active parent model and thinking level when model is omitted or empty", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		const { pi, tools, handlers } = makePi();
		pi.getThinkingLevel.mockReturnValue("xhigh");
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile, {
			model: { provider: "astra", id: "model" },
			modelRegistry: {
				getAvailable: () => [{ provider: "astra", id: "model" }],
			},
		});
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [
				{ id: "omitted", task: "inherit" },
				{ id: "empty", agent: "", model: "", task: "inherit" },
			],
		}, ctx);

		expect(managed.created.map((entry) => entry.config.modelRef)).toEqual(["astra/model", "astra/model"]);
		expect(managed.created.map((entry) => entry.config.thinkingLevel)).toEqual(["xhigh", "xhigh"]);
		const lifecycleLog = fs.readFileSync(path.join(tmpRoot!, "parent.subagents", "agents.jsonl"), "utf8");
		expect(lifecycleLog).not.toContain('"agent":""');
	});

	it("passes a persona's resolved model tier to the native child", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		fs.writeFileSync(parentSessionFile, "");
		fs.mkdirSync(path.join(tmpRoot!, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(tmpRoot!, ".pi", "model-tiers.json"),
			JSON.stringify({ cheap: "provider/model:high" }),
		);
		fs.writeFileSync(
			path.join(tmpRoot!, ".pi", "agents", "scout.md"),
			`---\nname: scout\ndescription: Locate code\nmodel: cheap\n---\nSearch only.`,
		);

		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{ id: "scout", agent: "scout", task: "locate code" }],
		}, ctx);

		expect(managed.created[0].config.modelRef).toBe("provider/model:high");
		expect(managed.created[0].config.thinkingLevel).toBeUndefined();
	});

	it("propagates persona model, normalized tool policy, skills, and cwd to a native child", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		const childCwd = path.join(tmpRoot!, "child-project");
		fs.writeFileSync(parentSessionFile, "");
		fs.mkdirSync(path.join(tmpRoot!, ".pi", "agents"), { recursive: true });
		fs.mkdirSync(childCwd);
		fs.writeFileSync(path.join(tmpRoot!, ".pi", "agents", "reviewer.md"), `---\nname: reviewer\ndescription: Review changes\ntools: send, respond\nskills: debugging\nmodel: pinned/model\n---\nReview carefully.`);

		const { pi, tools, handlers } = makePi();
		pi.getCommands.mockReturnValue([
			{
				name: "skill:debugging",
				source: "skill",
				sourceInfo: { path: "/skills/debugging/SKILL.md", source: "local", scope: "user", origin: "top-level" },
			},
		]);
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile, {
			modelRegistry: {
				getAvailable: () => [{ provider: "pinned", id: "model" }],
			},
		});
		await startSession(handlers, ctx);

		await execute(tools, "subagent", {
			agents: [{
			id: "reviewer",
			agent: "reviewer",
			model: "ignored/by-persona",
			task: "review",
			cwd: childCwd,
		}],
		}, ctx);

		expect(managed.created[0].config).toMatchObject({
			path: ["reviewer"],
			target: { kind: "new", cwd: childCwd },
			modelRef: "pinned/model",
			thinkingLevel: undefined,
			skillPaths: ["/skills/debugging/SKILL.md"],
			scope: {
				path: ["reviewer"],
				identity: { id: "reviewer" },
			},
		});
		const allowedTools = managed.created[0].config.toolPolicy.allowedTools;
		expect(allowedTools).toEqual(["board_read", "board_post", "wait"]);
		// Adjudicated: the specialist body rides as the spawn-declared persona
		// payload; only identity XML is appended as addendum.
		expect(managed.created[0].config.persona).toEqual({ name: "reviewer", body: "Review carefully." });
		expect(managed.created[0].config.appendSystemPrompt).not.toContain("Review carefully.");
	});

	it("surfaces a wholesale workspace override in the subagent tool result", async () => {
		const parentSessionFile = path.join(tmpRoot!, "parent.jsonl");
		const childCwd = path.join(tmpRoot!, "override-project");
		const plainCwd = path.join(tmpRoot!, "plain-project");
		fs.writeFileSync(parentSessionFile, "");
		fs.mkdirSync(path.join(tmpRoot!, ".pi", "agents"), { recursive: true });
		fs.mkdirSync(childCwd, { recursive: true });
		fs.mkdirSync(plainCwd, { recursive: true });
		fs.writeFileSync(
			path.join(childCwd, "AGENTS.md"),
			`---\nkind: persona\nname: ws-lead\n---\nYou are the workspace lead.`,
		);
		fs.writeFileSync(
			path.join(tmpRoot!, ".pi", "agents", "reviewer.md"),
			`---\nname: reviewer\ndescription: Review changes\n---\nReview carefully.`,
		);

		const { pi, tools, handlers } = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const ctx = makeContext(parentSessionFile);
		await startSession(handlers, ctx);

		const overridden = (await execute(
			tools,
			"subagent",
			{ agents: [{ id: "rev", persona: "reviewer", task: "review", cwd: childCwd }] },
			ctx,
		)) as { content?: { text?: string }[] };
		const plain = (await execute(
			tools,
			"subagent",
			{ agents: [{ id: "plain", persona: "reviewer", task: "review", cwd: plainCwd }] },
			ctx,
		)) as { content?: { text?: string }[] };

		const overrideText = String(overridden?.content?.[0]?.text ?? "");
		const plainText = String(plain?.content?.[0]?.text ?? "");
		expect(overrideText).toContain("persona 'reviewer' overridden by workspace persona 'ws-lead'");
		expect(overrideText).toContain(childCwd);
		expect(plainText).not.toContain("overridden by");
	});
});
