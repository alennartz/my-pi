import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, CreateAgentSessionOptions, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import askUser from "./index.ts";
import userEdit from "../user-edit/index.ts";
import sessionName from "../session-name/index.ts";
import personaWorkspaces from "../persona-workspaces/index.ts";
import { markSubagentChildSession } from "../subagents/child-session-marker.ts";

const uiTools = ["ask_user", "user_edit", "set_session_name"];
const directories: string[] = [];
const sessions: AgentSession[] = [];

afterEach(() => {
	for (const session of sessions.splice(0)) {session.dispose();}
	for (const directory of directories.splice(0)) {rmSync(directory, { recursive: true, force: true });}
});

async function start(options: {
	ui: boolean;
	mode?: "interactive" | "rpc";
	tools?: string[];
	excludeTools?: string[];
	noTools?: CreateAgentSessionOptions["noTools"];
	personaTools?: string;
	resumed?: boolean;
	child?: boolean;
	startReason?: "new" | "fork";
}) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-ui-gating-"));
	directories.push(cwd);
	if (options.personaTools) {
		writeFileSync(join(cwd, "AGENTS.md"), `---\nkind: persona\nname: tester\ntools: ${options.personaTools}\n---\nTest persona.\n`);
	}
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: join(cwd, "agent"),
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			...(options.personaTools ? [personaWorkspaces] : []),
			askUser,
			userEdit,
			sessionName,
		],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(cwd);
	if (options.child) {markSubagentChildSession(sessionManager);}
	if (options.resumed) {
		sessionManager.appendMessage({
			role: "system",
			content: "Earlier session",
			toolsAdded: uiTools.map((name) => ({ name, description: name, parameters: Type.Object({}) })),
			timestamp: Date.now(),
		});
	}
	const sessionStartReason = options.resumed ? "resume" : options.startReason;
	const { session } = await createAgentSession({
		cwd,
		agentDir: join(cwd, "agent"),
		resourceLoader,
		settingsManager,
		sessionManager,
		tools: options.tools,
		excludeTools: options.excludeTools,
		noTools: options.noTools,
		...(sessionStartReason ? { sessionStartEvent: { type: "session_start", reason: sessionStartReason } } : undefined),
	});
	sessions.push(session);
	await session.bindExtensions(options.ui
		? { mode: options.mode ?? "interactive", uiContext: { notify: () => {} } as ExtensionUIContext }
		: { mode: "print" });
	return session;
}

function registeredUiTools(session: AgentSession): string[] {
	return session.getAllTools().map((tool) => tool.name).filter((name) => uiTools.includes(name));
}

describe("UI tool availability in Pi", () => {
	it("does not register UI tools in headless sessions, even on reload or explicit activation", async () => {
		const session = await start({ ui: false, tools: uiTools });
		expect(registeredUiTools(session)).toEqual([]);
		session.setActiveToolsByName(uiTools);
		expect(session.getActiveToolNames().filter((name) => uiTools.includes(name))).toEqual([]);
		expect(session.getCallableToolNames().filter((name) => uiTools.includes(name))).toEqual([]);
		await session.reload();
		expect(registeredUiTools(session)).toEqual([]);
	});

	it.each(["interactive", "rpc"] as const)("registers UI tools in %s mode and keeps their exposure on reload", async (mode) => {
		const session = await start({ ui: true, mode });
		for (const check of [false, true]) {
			if (check) {await session.reload();}
			expect(registeredUiTools(session)).toEqual(expect.arrayContaining(uiTools));
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(uiTools));
			expect(session.getCallableToolNames()).toContain("set_session_name");
			expect(session.getCallableToolNames()).not.toContain("ask_user");
			expect(session.getCallableToolNames()).not.toContain("user_edit");
		}
	});

	it("honors SDK allowlists, including on reload", async () => {
		const session = await start({ ui: true, tools: ["read", "user_edit"] });
		for (const check of [false, true]) {
			if (check) {await session.reload();}
			expect(registeredUiTools(session)).toEqual(["user_edit"]);
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "user_edit"]));
		}
	});

	it("honors SDK denylists and noTools", async () => {
		const denied = await start({ ui: true, excludeTools: ["user_edit"] });
		expect(registeredUiTools(denied)).toEqual(expect.arrayContaining(["ask_user", "set_session_name"]));
		expect(registeredUiTools(denied)).not.toContain("user_edit");
		const disabled = await start({ ui: true, noTools: "all" });
		expect(registeredUiTools(disabled)).toEqual([]);
		const noBuiltins = await start({ ui: true, noTools: "builtin" });
		expect(registeredUiTools(noBuiltins)).toEqual(expect.arrayContaining(uiTools));
	});

	it.each([false, true])("preserves the UI gate when resuming with ui=%s", async (ui) => {
		const session = await start({ ui, resumed: true });
		expect(registeredUiTools(session).sort()).toEqual(ui ? [...uiTools].sort() : []);
		expect(session.getActiveToolNames().filter((name) => uiTools.includes(name)).sort())
			.toEqual(ui ? [...uiTools].sort() : []);
	});

	it.each(["new", "fork"] as const)("registers UI tools at %s session boundaries", async (startReason) => {
		const session = await start({ ui: true, startReason });
		expect(registeredUiTools(session)).toEqual(expect.arrayContaining(uiTools));
	});

	it.each([false, true])("applies the persona's tool list after UI registration with ui=%s", async (ui) => {
		const session = await start({ ui, personaTools: "read, user_edit" });
		for (const check of [false, true]) {
			if (check) {await session.reload();}
			expect(session.getActiveToolNames().sort()).toEqual(ui ? ["read", "user_edit"] : ["read"]);
		}
	});

	it("leaves child session tool restrictions in place", async () => {
		const session = await start({ ui: true, child: true, personaTools: "bash", tools: ["read", "user_edit"] });
		expect(session.getActiveToolNames().sort()).toEqual(["read", "user_edit"]);
	});
});
