import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applicableSnapshots, effectiveSpend } from "../lib/quota.js";
import source from "./openai-quota.js";

const APP_ID = "pi-test-app";
const BACKEND_ACCOUNT = "test-account";
const APP_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage/chatpass/apps";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const WEEK_SECONDS = 604_800;
const FIVE_HOURS_SECONDS = 18_000;

let agentDir: string;
let credentialFile: string;

function saveJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

function saveBackendCredential(overrides: Record<string, unknown> = {}): void {
	saveJson(credentialFile, {
		"openai-codex": {
			type: "oauth",
			access: "backend-access",
			refresh: "backend-refresh",
			expires: Date.now() + 3_600_000,
			accountId: BACKEND_ACCOUNT,
			...overrides,
		},
	});
}

function usageWindow(seconds = WEEK_SECONDS, used = 40) {
	return {
		used_percent: used,
		limit_window_seconds: seconds,
		reset_at: Math.floor(Date.now() / 1000) + 3600,
	};
}

function appResponse(windows: unknown[] = [usageWindow()]): Response {
	return Response.json({
		items: [
			{ id: "another-app", windows: [usageWindow(WEEK_SECONDS, 99)] },
			{ id: APP_ID, allowed_usage_percent: 50, windows },
		],
	});
}

function authToken(accountId: string): string {
	const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }))
		.toString("base64");
	return `e30.${payload}.signature`;
}

const settings = { windowBudgets: { [WEEK_SECONDS]: 100, [FIVE_HOURS_SECONDS]: 20 } };

describe("OpenAI app quota source", () => {
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "openai-quota-test-"));
		credentialFile = join(agentDir, "quota-credentials", "openai-codex", "auth.json");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		saveJson(join(agentDir, "auth.json"), {
			openai: { type: "oauth", access: "openai-access", refresh: "openai-refresh", expires: Date.now() + 3_600_000, clientId: APP_ID },
		});
		saveBackendCredential();
		vi.stubGlobal("fetch", vi.fn(async () => appResponse()));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("maps the active app's reported windows to configured API-dollar budgets", async () => {
		const weekly = usageWindow(WEEK_SECONDS, 40);
		const fiveHours = usageWindow(FIVE_HOURS_SECONDS, 25);
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe(APP_USAGE_URL);
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer backend-access");
			expect(new Headers(init?.headers).get("ChatGPT-Account-Id")).toBe(BACKEND_ACCOUNT);
			expect(init?.redirect).toBe("error");
			return appResponse([weekly, fiveHours]);
		}));

		const before = Date.now();
		const result = await source.getUsage({ settings });
		const after = Date.now();
		expect(result.snapshots).toHaveLength(2);
		expect(result.snapshots[0]).toMatchObject({
			label: "Weekly", spend: 40, quota: 100,
			windowEnd: weekly.reset_at * 1000,
			windowStart: (weekly.reset_at - WEEK_SECONDS) * 1000,
		});
		expect(result.snapshots[1]).toMatchObject({
			label: "5-hour", spend: 5, quota: 20,
			windowEnd: fiveHours.reset_at * 1000,
			windowStart: (fiveHours.reset_at - FIVE_HOURS_SECONDS) * 1000,
		});
		expect(result.snapshots.every((snapshot) => snapshot.asOf >= before && snapshot.asOf <= after)).toBe(true);
		expect(applicableSnapshots(result.snapshots, [], after)).toHaveLength(2);
		const snapshot = result.snapshots[0];
		expect(effectiveSpend(snapshot, [{ timestamp: snapshot.asOf + 1, cost: 2 }])).toBe(42);
	});

	it("rejects a missing budget rather than silently dropping a reported window", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => appResponse([usageWindow(), usageWindow(FIVE_HOURS_SECONDS)])));
		await expect(source.getUsage({ settings: { windowBudgets: { [WEEK_SECONDS]: 100 } } }))
			.rejects.toThrow(String(FIVE_HOURS_SECONDS));
	});

	it.each([
		["no matching app", { items: [{ id: "someone-else", windows: [usageWindow()] }] }],
		["ambiguous app", { items: [{ id: APP_ID, windows: [usageWindow()] }, { id: APP_ID, windows: [usageWindow()] }] }],
		["missing windows", { items: [{ id: APP_ID, windows: [] }] }],
		["invalid usage", { items: [{ id: APP_ID, windows: [{ ...usageWindow(), used_percent: -1 }] }] }],
		["expired window", { items: [{ id: APP_ID, windows: [{ ...usageWindow(), reset_at: 1 }] }] }],
		["missing items", {}],
	])("rejects %s", async (_name, payload) => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload)));
		await expect(source.getUsage({ settings })).rejects.toThrow("openai quota:");
	});

	it("rejects missing auth and bad configuration without sending a request", async () => {
		const fetchMock = vi.mocked(fetch);
		await expect(source.getUsage({ settings: {} })).rejects.toThrow("windowBudgets");
		saveJson(join(agentDir, "auth.json"), { openai: { type: "api_key", key: "api-key" } });
		await expect(source.getUsage({ settings })).rejects.toThrow("ChatGPT login");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("uses the configured credential path and does not expose upstream response bodies in errors", async () => {
		const customPath = join(agentDir, "separate", "auth.json");
		saveJson(customPath, JSON.parse(readFileSync(credentialFile, "utf8")));
		rmSync(credentialFile);
		vi.stubGlobal("fetch", vi.fn(async () => new Response("private upstream content", { status: 401 })));
		await expect(source.getUsage({ settings: { ...settings, credentialPath: customPath } }))
			.rejects.toThrow("app usage request failed (401)");
	});

	it("refreshes and persists an expired isolated credential before fetching usage", async () => {
		saveBackendCredential({ expires: Date.now() - 1000 });
		const normalAuthBefore = readFileSync(join(agentDir, "auth.json"), "utf8");
		const newAccess = authToken(BACKEND_ACCOUNT);
		let refreshUsed = false;
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === TOKEN_URL) {
				if (refreshUsed) {return new Response("already used", { status: 401 });}
				refreshUsed = true;
				return Response.json({ access_token: newAccess, refresh_token: "rotated-refresh", expires_in: 3600 });
			}
			expect(String(input)).toBe(APP_USAGE_URL);
			expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${newAccess}`);
			return appResponse();
		}));

		const results = await Promise.all([source.getUsage({ settings }), source.getUsage({ settings })]);
		expect(results.map((result) => result.snapshots[0]?.spend)).toEqual([40, 40]);
		const saved = JSON.parse(readFileSync(credentialFile, "utf8"));
		expect(saved["openai-codex"].refresh).toBe("rotated-refresh");
		expect(readFileSync(join(agentDir, "auth.json"), "utf8")).toBe(normalAuthBefore);
	});

	it("preserves the credential and hides response bodies when refresh fails", async () => {
		saveBackendCredential({ expires: Date.now() - 1000 });
		vi.stubGlobal("fetch", vi.fn(async () => new Response("private token response", { status: 401 })));
		await expect(source.getUsage({ settings })).rejects.toThrow("OAuth refresh failed");
		const saved = JSON.parse(readFileSync(credentialFile, "utf8"));
		expect(saved["openai-codex"].refresh).toBe("backend-refresh");
	});

	it("honors cancellation before reading usage", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(source.getUsage({ settings, signal: controller.signal })).rejects.toHaveProperty("name", "AbortError");
	});
});
