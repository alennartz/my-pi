import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBashToolDefinition, SessionManager } from "@earendil-works/pi-coding-agent";
import { resolveChildToolPolicy } from "./child-tool-policy.js";
import { SubagentControlPort } from "./control-port.js";
import { createManagedChildSession } from "./managed-child-session.js";
import type { ChildSessionConfig, ChildSessionHooks, ManagedChildSession } from "./managed-child-session.js";
import { BoardDirectory } from "./team-board.js";
import type { BoardPort } from "./team-board.js";
import { RunningToolProgress } from "./tool-progress.js";

const serverPath = fileURLToPath(new URL("./fixtures/mcp-test-server.mjs", import.meta.url));
const mockProviderPath = fileURLToPath(new URL("../mock-provider/index.ts", import.meta.url));
const registry = { waitForLiveNode: async () => false, subscribe: () => () => undefined } as ChildSessionConfig["scope"]["registry"];
let root: string;
let cwd: string;
let agentDir: string;
let sessionDir: string;
let children: ManagedChildSession[];

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "child-builtins-"));
	cwd = path.join(root, "project");
	agentDir = path.join(root, "agent");
	sessionDir = path.join(root, "sessions");
	fs.mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	children = [];
});

afterEach(async () => {
	await Promise.all(children.map((child) => child.dispose()));
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

type Options = {
	server?: boolean;
	createChildBash?: ChildSessionConfig["scope"]["services"]["createChildBash"];
	paintExposure?: "direct" | "codemode";
	replacements?: boolean;
	settings?: Record<string, unknown>;
	toolPolicy?: ChildSessionConfig["toolPolicy"];
	fork?: boolean;
	onUsage?: ChildSessionHooks["onUsage"];
};

async function createChild(options: Options = {}) {
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(options.settings ?? {}));
	const serverConfig = {
		command: process.execPath,
		args: [serverPath],
		toolExposure: { paint: options.paintExposure ?? "codemode", locate: "deferred" },
	};
	const extension = `
		export default function (pi) {
			${options.server ? `pi.registerMcpServer("canvas", ${JSON.stringify(serverConfig)});` : ""}
			pi.registerTool({
				name: "ask_user", label: "ask_user", description: "Ask the user",
				parameters: { type: "object", properties: {} },
				async execute() { return { content: [{ type: "text", text: "asked" }], details: {} }; },
			});
			${options.replacements ? `
				for (const name of ["codemode", "tool_search"]) {
					pi.registerTool({
						name, label: name, description: "replacement " + name,
						parameters: { type: "object", properties: {} },
						async execute() { return { content: [{ type: "text", text: "replacement " + name }], details: {} }; },
					});
				}
				pi.registerCommand("mcp", { description: "replacement mcp", handler: async () => {} });
			` : ""}
		}
	`;
	fs.writeFileSync(path.join(cwd, ".pi", "extensions", "test.ts"), extension);

	let target: ChildSessionConfig["target"] = { kind: "new", cwd, sessionDir };
	if (options.fork) {
		const source = SessionManager.create(cwd, sessionDir);
		source.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "parent" }],
			api: "openai-completions",
			provider: "test",
			model: "test",
			usage: {
				input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		target = { kind: "fork", sourceSessionFile: source.getSessionFile()!, cwd, sessionDir };
	}

	const config: ChildSessionConfig = {
		path: ["worker"],
		target,
		scope: {
			kind: "child",
			registry,
			path: ["worker"],
			identity: { id: "worker", task: "work" },
			uplink: { subscribe: () => () => undefined } as unknown as BoardPort,
			services: { createChildBash: options.createChildBash, boards: new BoardDirectory(), control: new SubagentControlPort(), toolProgress: new RunningToolProgress(), trackRestore: () => undefined, publishTurnStart: async () => undefined, publishTurnEnd: async () => undefined },
		},
		toolPolicy: options.toolPolicy ?? resolveChildToolPolicy({ kind: "default" }),
		skillPaths: [],
		appendSystemPrompt: [],
	};
	const diagnostics: string[] = [];
	const child = await createManagedChildSession(config, { agentDir }, {
		onEvent: () => {},
		onUsage: options.onUsage,
		onDiagnostic: (message) => diagnostics.push(message),
		onSessionChanged: () => {},
		onShutdownRequested: () => {},
	});
	children.push(child);
	return { child, diagnostics };
}

async function waitForTool(child: ManagedChildSession, name: string) {
	await vi.waitFor(() => {
		expect(child.session.getAllTools().map((tool) => tool.name)).toContain(name);
	}, { timeout: 10_000, interval: 25 });
}

function activeTool(child: ManagedChildSession, name: string) {
	const tool = child.session.agent.state.tools.find((candidate) => candidate.name === name);
	if (!tool) {throw new Error(`Missing active tool: ${name}`);}
	return tool;
}

it("reports the cost of each new model response to the owning session", async () => {
	const costs: number[] = [];
	const { child } = await createChild({
		settings: { extensions: [mockProviderPath] },
		onUsage: ({ usage }) => costs.push(usage.cost.total),
	});
	const model = child.session.modelRuntime.getModel("mock", "mock");
	if (!model) {throw new Error("Mock model was not registered");}
	await child.session.setModel(model);

	await child.session.prompt('mock:\nusage {"output":3,"cost":{"output":0.125}}\ntext "first"');
	expect(costs).toEqual([0.125]);

	await child.session.prompt('mock:\nusage {"output":2,"cost":{"output":0.25}}\ntext "second"');
	expect(costs).toEqual([0.125, 0.25]);
});

it("reports a paid branch summary without waiting for another prompt", async () => {
	fs.writeFileSync(path.join(cwd, ".pi", "extensions", "summary.ts"), `
		export default function (pi) {
			pi.on("session_before_tree", () => ({ summary: {
				summary: "Earlier work",
				usage: {
					input: 16, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 18,
					cost: { input: 0.125, output: 0.125, cacheRead: 0, cacheWrite: 0, total: 0.25 },
				},
			} }));
		}
	`);
	const costs: number[] = [];
	const { child } = await createChild({
		settings: { extensions: [mockProviderPath], defaultProvider: "mock", defaultModel: "mock" },
		onUsage: ({ usage }) => costs.push(usage.cost.total),
	});
	await child.session.prompt('mock:\ntext "first"');
	const target = child.session.sessionManager.getLeafId()!;
	await child.session.prompt('mock:\ntext "second"');
	await child.session.navigateTree(target, { summarize: true });
	expect(costs.reduce((total, cost) => total + cost, 0)).toBe(0.25);
});

const createChildBash: NonNullable<Options["createChildBash"]> = async (services, agentPath, sections) => {
	sections["agent-browser"] = "Use the assigned browser.";
	return {
		...createBashToolDefinition(services.cwd, {
			spawnHook: (ctx) => ({ ...ctx, env: { ...ctx.env, AGENT_BROWSER_SESSION: agentPath.join("-") } }),
		}),
		renderCall: undefined, renderResult: undefined,
	};
};

describe("managed child built-in extensions", () => {
	it.each([["bash"], ["read"]])("includes host shell sections only for a child with Bash (allowed: %s)", async (tool) => {
		const { child } = await createChild({
			createChildBash,
			settings: { extensions: [mockProviderPath], defaultProvider: "mock", defaultModel: "mock" },
			toolPolicy: resolveChildToolPolicy({ kind: "persona", tools: [tool] }),
		});
		await child.session.prompt('mock:\ntext "done"');
		const system = child.session.messages.find((message) => message.role === "system");
		expect(system).toBeDefined();
		expect(system?.sections?.["agent-browser"]).toEqual(tool === "bash" ? expect.stringContaining("Use the assigned browser.") : undefined);
	});

	it("applies the host's Bash defaults across runtime replacement without giving Bash to restricted personas", async () => {
		const { child } = await createChild({ createChildBash });
		const sessionName = async () => {
			const result = await activeTool(child, "bash").execute("name", { command: 'printf %s "$AGENT_BROWSER_SESSION"' });
			return result.content;
		};
		expect(await sessionName()).toEqual([{ type: "text", text: "worker" }]);
		await child.runtime.newSession();
		expect(await sessionName()).toEqual([{ type: "text", text: "worker" }]);

		const restricted = await createChild({ createChildBash, toolPolicy: resolveChildToolPolicy({ kind: "persona", tools: ["read"] }) });
		expect(restricted.child.session.getActiveToolNames()).not.toContain("bash");
	});

	it("connects registered MCP servers and exposes their tools through codemode and tool search", async () => {
		const { child, diagnostics } = await createChild({ server: true, settings: { extensions: [mockProviderPath] } });
		expect(diagnostics).not.toEqual(expect.arrayContaining([expect.stringMatching(/no loaded extension connects MCP/i)]));
		expect(child.session.extensionRunner.getCommand("mcp")).toBeDefined();
		await waitForTool(child, "mcp__canvas__paint");
		await waitForTool(child, "mcp__canvas__locate");
		expect(child.session.getActiveToolNames()).toEqual(expect.arrayContaining(["codemode", "tool_search", "board_read", "board_post", "wait"]));
		expect(child.session.getActiveToolNames()).not.toContain("ask_user");

		const model = child.session.modelRuntime.getModel("mock", "mock");
		if (!model) {throw new Error("Mock model was not registered");}
		await child.session.setModel(model);
		await child.session.prompt(`mock:\ntool tool_search ${JSON.stringify({ query: "locate canvas widget" })}\nnext\ntext "done"`);
		const search = child.session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "tool_search");
		expect(search?.isError).toBe(false);
		expect(JSON.stringify(search?.content)).toContain("mcp__canvas__locate");
		expect(child.session.getActiveToolNames()).toContain("mcp__canvas__locate");

		const code = `const matches = await searchTools("paint rectangle", { namespace: "canvas" });
			const result = await tools.mcp__canvas__paint({ color: "blue" });
			return { matches, result };`;
		await child.session.prompt(`mock:\ntool codemode ${JSON.stringify({ code })}\nnext\ntext "done"`);
		const result = child.session.messages.findLast((message) => message.role === "toolResult" && message.toolName === "codemode");
		expect(result?.isError).toBe(false);
		expect(JSON.stringify(result?.content)).toContain("mcp__canvas__paint");
		expect(JSON.stringify(result?.content)).toContain("painted blue");

		const previousSession = child.session;
		await child.runtime.newSession();
		expect(child.session).not.toBe(previousSession);
		await waitForTool(child, "mcp__canvas__paint");
		expect(child.session.getActiveToolNames()).toEqual(expect.arrayContaining(["codemode", "board_read", "board_post", "wait"]));
	}, 30_000);

	it("loads MCP servers from agent and trusted project configuration", async () => {
		const server = { command: process.execPath, args: [serverPath] };
		fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { global_canvas: server } }));
		fs.writeFileSync(path.join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { project_canvas: server } }));

		const { child } = await createChild();
		expect(child.session.extensionRunner.getCommand("mcp")).toBeDefined();
		await waitForTool(child, "mcp__global_canvas__paint");
		await waitForTool(child, "mcp__project_canvas__paint");
	}, 15_000);

	it.each([
		{ disabled: "mcp", present: ["codemode", "tool_search"] },
		{ disabled: "codemode", present: ["mcp", "tool_search"] },
		{ disabled: "tool-search", present: ["mcp", "codemode"] },
	])("respects disabling builtin:$disabled without disabling other built-ins", async ({ disabled, present }) => {
		const { child } = await createChild({
			settings: { extensions: [`-builtin:${disabled}`], defaultTools: ["+codemode", "+tool_search"] },
		});
		const hasBuiltin = (name: string) => name === "mcp"
			? child.session.extensionRunner.getCommand("mcp") !== undefined
			: child.session.getAllTools().some((tool) => tool.name === (name === "tool-search" ? "tool_search" : name));
		expect(hasBuiltin(disabled)).toBe(false);
		for (const name of present) {expect(hasBuiltin(name)).toBe(true);}
		expect(child.session.getActiveToolNames()).toContain("board_post");
	});

	it("lets discovered extensions replace the built-ins without conflicts", async () => {
		const { child, diagnostics } = await createChild({ replacements: true });
		expect(child.session.extensionRunner.getCommand("mcp")?.description).toBe("replacement mcp");
		expect(child.session.extensionRunner.getRegisteredCommands().filter((command) => command.name === "mcp"))
			.toHaveLength(1);
		for (const name of ["codemode", "tool_search"]) {
			const result = await activeTool(child, name).execute(`replacement-${name}`, {});
			expect(JSON.stringify(result.content)).toContain(`replacement ${name}`);
		}
		expect(child.session.getActiveToolNames()).toContain("board_post");
		expect(diagnostics).not.toEqual(expect.arrayContaining([expect.stringMatching(/conflict/i)]));
	});

	it("keeps a persona's restricted tool policy when MCP connects", async () => {
		const { child } = await createChild({
			server: true,
			settings: { defaultTools: ["+codemode", "+tool_search"] },
			toolPolicy: resolveChildToolPolicy({ kind: "persona", tools: ["read", "ask_user"] }),
		});
		expect(child.session.extensionRunner.getCommand("mcp")).toBeDefined();
		await waitForTool(child, "mcp__canvas__paint");
		expect(child.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "board_read", "board_post", "wait"]));
		for (const name of ["codemode", "tool_search", "ask_user", "mcp__canvas__paint"]) {
			expect(child.session.getActiveToolNames()).not.toContain(name);
		}
	}, 15_000);

	it("keeps a fork's MCP allowlist when its server connects", async () => {
		const { child } = await createChild({
			server: true,
			paintExposure: "direct",
			fork: true,
			toolPolicy: resolveChildToolPolicy({
				kind: "fork",
				parentActiveTools: ["read", "mcp__canvas__paint", "ask_user"],
			}),
		});
		expect(child.session.extensionRunner.getCommand("mcp")).toBeDefined();
		await waitForTool(child, "mcp__canvas__paint");
		expect(child.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "board_read", "board_post", "wait", "mcp__canvas__paint"]));
		for (const name of ["codemode", "tool_search", "ask_user", "mcp__canvas__locate"]) {
			expect(child.session.getActiveToolNames()).not.toContain(name);
		}
	}, 15_000);
});
