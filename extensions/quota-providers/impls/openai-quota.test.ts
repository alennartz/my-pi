import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applicableSnapshots, effectiveSpend } from "../lib/quota.js";
import source from "./openai-quota.js";

const BACKEND_ACCOUNT = "test-account";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const WEEK_SECONDS = 604_800;
const FIVE_HOURS_SECONDS = 18_000;
const NOW = Date.UTC(2026, 11, 9, 3, 0);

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
		reset_at: NOW / 1000 + 3600,
	};
}

function usageResponse(primary = usageWindow(), secondary: ReturnType<typeof usageWindow> | null = null): Response {
	return Response.json({
		rate_limit: { primary_window: primary, secondary_window: secondary },
		items: [{ id: "unrelated-app", windows: [usageWindow(WEEK_SECONDS, 1)] }],
	});
}

function authToken(accountId: string): string {
	const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }))
		.toString("base64");
	return `e30.${payload}.signature`;
}

const settings = { windowBudgets: { [WEEK_SECONDS]: 100, [FIVE_HOURS_SECONDS]: 20 } };

describe("OpenAI account quota source", () => {
	beforeEach(() => {
		vi.spyOn(Date, "now").mockReturnValue(NOW);
		agentDir = mkdtempSync(join(tmpdir(), "openai-quota-test-"));
		credentialFile = join(agentDir, "quota-credentials", "openai-codex", "auth.json");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		saveJson(join(agentDir, "auth.json"), {
			openai: { type: "oauth", access: "openai-access", refresh: "openai-refresh", expires: Date.now() + 3_600_000 },
		});
		saveBackendCredential();
		vi.stubGlobal("fetch", vi.fn(async () => usageResponse()));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("maps root account windows to configured API-dollar budgets", async () => {
		const weekly = usageWindow(WEEK_SECONDS, 40);
		const fiveHours = usageWindow(FIVE_HOURS_SECONDS, 25);
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe(USAGE_URL);
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer backend-access");
			expect(new Headers(init?.headers).get("ChatGPT-Account-Id")).toBe(BACKEND_ACCOUNT);
			expect(init?.redirect).toBe("error");
			return usageResponse(weekly, fiveHours);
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
		vi.stubGlobal("fetch", vi.fn(async () => usageResponse(usageWindow(), usageWindow(FIVE_HOURS_SECONDS))));
		await expect(source.getUsage({ settings: { windowBudgets: { [WEEK_SECONDS]: 100 } } }))
			.rejects.toThrow(String(FIVE_HOURS_SECONDS));
	});

	it("uses weekly root usage without requiring a normal app login or a second window", async () => {
		rmSync(join(agentDir, "auth.json"));
		vi.stubGlobal("fetch", vi.fn(async () => usageResponse(usageWindow(WEEK_SECONDS, 76))));
		const result = await source.getUsage({ settings: { windowBudgets: { [WEEK_SECONDS]: 420 } } });
		expect(result.snapshots).toHaveLength(1);
		expect(result.snapshots[0].spend).toBeCloseTo(319.2);
	});

	it("accepts an absent primary window when a secondary window is reported", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({
			rate_limit: { secondary_window: usageWindow() },
		})));
		const result = await source.getUsage({ settings });
		expect(result.snapshots).toHaveLength(1);
		expect(result.snapshots[0].spend).toBe(40);
	});

	it.each([
		["missing rate limit", {}],
		["null rate limit", { rate_limit: null }],
		["missing windows", { rate_limit: {} }],
		["null windows", { rate_limit: { primary_window: null, secondary_window: null } }],
		["malformed secondary window", { rate_limit: { primary_window: usageWindow(), secondary_window: false } }],
		["invalid usage", { rate_limit: { primary_window: { ...usageWindow(), used_percent: -1 } } }],
		["expired window", { rate_limit: { primary_window: { ...usageWindow(), reset_at: 1 } } }],
		["invalid duration", { rate_limit: { primary_window: { ...usageWindow(), limit_window_seconds: 0 } } }],
	])("rejects %s", async (_name, payload) => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload)));
		await expect(source.getUsage({ settings })).rejects.toThrow("openai quota:");
	});

	it("rejects missing auth and bad configuration without sending a request", async () => {
		const fetchMock = vi.mocked(fetch);
		await expect(source.getUsage({ settings: {} })).rejects.toThrow("windowBudgets");
		rmSync(credentialFile);
		await expect(source.getUsage({ settings })).rejects.toThrow("Codex OAuth credential is missing");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("uses the configured credential path and does not expose upstream response bodies in errors", async () => {
		const customPath = join(agentDir, "separate", "auth.json");
		saveJson(customPath, JSON.parse(readFileSync(credentialFile, "utf8")));
		rmSync(credentialFile);
		vi.stubGlobal("fetch", vi.fn(async () => new Response("private upstream content", { status: 401 })));
		await expect(source.getUsage({ settings: { ...settings, credentialPath: customPath } }))
			.rejects.toThrow(/^openai quota: account usage request failed \(401\)$/);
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
			expect(String(input)).toBe(USAGE_URL);
			expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${newAccess}`);
			return usageResponse();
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
