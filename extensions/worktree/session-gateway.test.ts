import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createSessionGateway } from "./index.ts";

function makeTempDirs(onTestFinished: (cleanup: () => void) => void) {
	const root = mkdtempSync(join(tmpdir(), "worktree-session-gateway-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	onTestFinished(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		sessionDir: join(root, "sessions"),
		mainCwd: join(root, "main"),
		worktreeCwd: join(root, "worktree"),
	};
}

describe("worktree session gateway", () => {
	it("create writes the session header immediately in the custom store", async ({ onTestFinished }) => {
		const { sessionDir, mainCwd, worktreeCwd } = makeTempDirs(onTestFinished);
		const gateway = createSessionGateway(mainCwd, SessionManager.create(mainCwd, sessionDir));

		const sessionFile = await gateway.create(worktreeCwd);

		// pi persists sessions lazily (nothing hits disk before the first
		// assistant message), but switchSession resolves the new session's cwd
		// from the file header — a missing file silently falls back to
		// process.cwd(). The gateway must therefore persist the header eagerly.
		expect(existsSync(sessionFile)).toBe(true);
		expect(dirname(sessionFile)).toBe(sessionDir);
		expect(SessionManager.open(sessionFile).getCwd()).toBe(worktreeCwd);
	});

	it("continueRecent returns undefined when no session exists on disk", async ({ onTestFinished }) => {
		const { mainCwd, worktreeCwd } = makeTempDirs(onTestFinished);
		const gateway = createSessionGateway(mainCwd);

		// SessionManager.continueRecent falls back to creating a fresh, lazily
		// persisted session whose file does not exist yet. The gateway must not
		// surface that phantom path — the controller would switchSession into a
		// file whose header can never be read.
		expect(await gateway.continueRecent(worktreeCwd)).toBeUndefined();
	});

	it.for(["fresh", "fork"] as const)("stores a %s session under the main checkout", async (choice, { onTestFinished }) => {
		const { mainCwd, worktreeCwd } = makeTempDirs(onTestFinished);
		const source = SessionManager.create(worktreeCwd);
		source.appendMessage({
			role: "user",
			content: [{ type: "text", text: "start work" }],
			timestamp: Date.now(),
		});
		const targetCwd = join(dirname(worktreeCwd), "sibling");
		const gateway = createSessionGateway(mainCwd, source);

		const created = choice === "fresh"
			? await gateway.create(targetCwd)
			: await gateway.forkFrom(source.getSessionFile()!, targetCwd);

		expect(dirname(created)).toBe(SessionManager.create(mainCwd).getSessionDir());
		expect(SessionManager.open(created).getCwd()).toBe(targetCwd);
		expect(await gateway.continueRecent(targetCwd)).toBe(created);
	});

	it("resumes the latest matching session across the repo and worktree stores", async ({ onTestFinished }) => {
		const { mainCwd, worktreeCwd } = makeTempDirs(onTestFinished);
		const gateway = createSessionGateway(mainCwd);
		const inRepo = await gateway.create(worktreeCwd);
		const unrelated = await gateway.create(mainCwd);
		utimesSync(inRepo, 1, 1);
		utimesSync(unrelated, 3, 3);

		expect(await gateway.continueRecent(worktreeCwd)).toBe(inRepo);

		const inWorktree = await createSessionGateway(worktreeCwd).create(worktreeCwd);
		utimesSync(inWorktree, 2, 2);
		expect(await gateway.continueRecent(worktreeCwd)).toBe(inWorktree);

		utimesSync(inRepo, 4, 4);
		expect(await gateway.continueRecent(worktreeCwd)).toBe(inRepo);
	});

	it("does not resume another checkout from a mixed default store", async ({ onTestFinished }) => {
		const { mainCwd, worktreeCwd } = makeTempDirs(onTestFinished);
		const gateway = createSessionGateway(mainCwd, SessionManager.create(worktreeCwd));
		const expected = await gateway.create(mainCwd);
		const unrelated = await gateway.create(worktreeCwd);
		utimesSync(expected, 1, 1);
		utimesSync(unrelated, 2, 2);

		expect(await gateway.continueRecent(mainCwd)).toBe(expected);
	});

	it("forks into the destination default store and records the cleanup notice", async ({ onTestFinished }) => {
		const { mainCwd, worktreeCwd } = makeTempDirs(onTestFinished);
		const targetCwd = mainCwd;
		const source = SessionManager.create(worktreeCwd);
		source.appendMessage({
			role: "user",
			content: [{ type: "text", text: "finish the work" }],
			timestamp: Date.now(),
		});
		const sourceFile = source.getSessionFile()!;
		const gateway = createSessionGateway(mainCwd, source);
		const notice = "Worktree cleanup completed. The source branch was deleted.";

		const forkedFile = await gateway.forkFrom(sourceFile, targetCwd, { transitionMessage: notice });
		expect(dirname(forkedFile)).toBe(SessionManager.create(targetCwd).getSessionDir());
		const entries = readFileSync(forkedFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));

		expect(entries).toContainEqual(expect.objectContaining({
			type: "custom_message",
			customType: "worktree:moved",
			content: notice,
			display: true,
		}));
	});
});
