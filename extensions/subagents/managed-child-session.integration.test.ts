import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { childAgentPath, formatAgentPath } from './agent-path.js';
import type { AgentPath } from './agent-path.js';
import { createManagedChildSession } from './managed-child-session.js';
import type { ChildSessionConfig } from './managed-child-session.js';
import type { MessagePort } from "./message-router.js";
import { SubagentControlPort } from "./control-port.js";
import { RunningToolProgress } from "./tool-progress.js";

const registry = {
	waitForLiveNode: async () => false,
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
			services: { control: new SubagentControlPort(), toolProgress: new RunningToolProgress(), trackRestore: () => undefined },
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
