import { join } from "node:path";
import { ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/pi-ai";
import { expandHome, resolveAgentDir } from "../lib/config.js";
import type { ImplContext, QuotaSource, UsageSnapshot } from "../lib/types.js";

const APP_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage/chatpass/apps";
const REQUEST_TIMEOUT_MS = 30_000;

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function readBudgets(settings: Record<string, JsonValue>) {
	const configured = record(settings.windowBudgets);
	if (!configured || Object.keys(configured).length === 0) {
		throw new Error("openai quota: set windowBudgets to API-dollar budgets keyed by window length in seconds");
	}
	const budgets: Record<string, number> = {};
	for (const [seconds, value] of Object.entries(configured)) {
		if (!/^[1-9]\d*$/.test(seconds) || typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
			throw new Error("openai quota: windowBudgets requires positive window lengths and dollar budgets");
		}
		budgets[seconds] = value;
	}
	return budgets;
}

function credentialPath(settings: Record<string, JsonValue>, agentDir: string): string {
	const configured = settings.credentialPath;
	if (configured === undefined) {
		return join(agentDir, "quota-credentials", "openai-codex", "auth.json");
	}
	if (typeof configured !== "string" || configured.trim() === "") {
		throw new Error("openai quota: credentialPath must be a non-empty path");
	}
	return expandHome(configured);
}

function activeClientId(agentDir: string): string {
	const credential = readStoredCredential("openai", join(agentDir, "auth.json"));
	if (credential?.type !== "oauth" || typeof credential.clientId !== "string" || !credential.clientId.trim()) {
		throw new Error("openai quota: the active OpenAI ChatGPT login must include a client ID");
	}
	return credential.clientId;
}

async function backendAuth(path: string, signal: AbortSignal): Promise<{ access: string; accountId: string }> {
	if (readStoredCredential("openai-codex", path)?.type !== "oauth") {
		throw new Error("openai quota: the separate OpenAI Codex OAuth credential is missing");
	}
	const runtime = await ModelRuntime.create({ authPath: path, modelsPath: null, refreshOnCreate: false, signal });
	let access: string | undefined;
	try {
		access = (await runtime.getAuth("openai-codex", { signal }))?.auth.apiKey;
	} finally {
		await runtime.settleCredentialWrites();
	}
	const credential = readStoredCredential("openai-codex", path);
	if (!access || credential?.type !== "oauth" || typeof credential.accountId !== "string" || !credential.accountId) {
		throw new Error("openai quota: the OpenAI Codex OAuth credential is invalid");
	}
	return { access, accountId: credential.accountId };
}

function windowLabel(seconds: number): string {
	if (seconds === 604_800) {return "Weekly";}
	if (seconds % 86_400 === 0) {return `${seconds / 86_400}-day`;}
	if (seconds % 3600 === 0) {return `${seconds / 3600}-hour`;}
	return `${seconds}-second`;
}

function usageSnapshots(payload: unknown, clientId: string, budgets: Record<string, number>, asOf: number): UsageSnapshot[] {
	const items = record(payload)?.items;
	if (!Array.isArray(items)) {
		throw new Error("openai quota: app usage response did not contain an items array");
	}
	const matches = items.map(record).filter((item) => item?.id === clientId);
	if (matches.length !== 1) {
		throw new Error("openai quota: active OpenAI app was not uniquely found in the ChatGPT account");
	}
	const windows = matches[0]?.windows;
	if (!Array.isArray(windows) || windows.length === 0) {
		throw new Error("openai quota: the active app did not report any usage windows");
	}
	return windows.map((item) => {
		const window = record(item);
		const used = window?.used_percent;
		const seconds = window?.limit_window_seconds;
		const reset = window?.reset_at;
		if (
			typeof used !== "number" || !Number.isFinite(used) || used < 0 ||
			typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0 ||
			typeof reset !== "number" || !Number.isFinite(reset) || reset <= 0
		) {
			throw new Error("openai quota: app usage response contained an invalid window");
		}
		const windowEnd = reset * 1000;
		const windowStart = windowEnd - seconds * 1000;
		if (!Number.isSafeInteger(windowEnd) || !Number.isSafeInteger(windowStart) || windowEnd <= asOf || windowStart > asOf) {
			throw new Error("openai quota: app usage response contained an inactive window");
		}
		const quota = budgets[String(seconds)];
		if (quota === undefined) {
			throw new Error(`openai quota: set windowBudgets["${seconds}"] for the reported window`);
		}
		const spend = quota * (used / 100);
		if (!Number.isFinite(spend)) {
			throw new Error("openai quota: app usage could not be mapped to the configured budget");
		}
		return { label: windowLabel(seconds), spend, quota, windowStart, windowEnd, asOf };
	});
}

async function readUsage(context: ImplContext) {
	const signal = context.signal
		? AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
		: AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	signal.throwIfAborted();
	const budgets = readBudgets(context.settings);
	const agentDir = resolveAgentDir();
	const clientId = activeClientId(agentDir);
	const auth = await backendAuth(credentialPath(context.settings, agentDir), signal);
	const asOf = Date.now();
	const response = await fetch(APP_USAGE_URL, {
		headers: {
			Authorization: `Bearer ${auth.access}`,
			"ChatGPT-Account-Id": auth.accountId,
			Accept: "application/json",
		},
		redirect: "error",
		signal,
	});
	if (!response.ok) {
		throw new Error(`openai quota: app usage request failed (${response.status})`);
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		signal.throwIfAborted();
		throw new Error("openai quota: app usage response was not valid JSON");
	}
	return { snapshots: usageSnapshots(payload, clientId, budgets, asOf), modelLimitIds: {} };
}

const openaiQuota: QuotaSource = { getUsage: readUsage };
export default openaiQuota;
