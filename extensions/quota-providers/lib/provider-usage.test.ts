import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cachePaths } from "./config.js";
import { refreshProviderUsage } from "./provider-usage.js";

const dirs: string[] = [];
function agentDir() {
	const dir = mkdtempSync(join(tmpdir(), "quota-poll-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

it("starts only one runner per provider cache across extension loads and permits retries after failure", async () => {
	const dir = agentDir();
	const paths = cachePaths(dir, "one");
	vi.resetModules();
	const peer = await import("./provider-usage.js");
	const gate = Promise.withResolvers<void>();
	const poll = vi.fn(() => gate.promise);
	const independent = vi.fn(async () => {});
	const first = refreshProviderUsage(paths, 300, poll);
	const overlap = peer.refreshProviderUsage(paths, 300, poll);
	await Promise.all([
		peer.refreshProviderUsage(cachePaths(dir, "two"), 300, independent),
		peer.refreshProviderUsage(cachePaths(agentDir(), "one"), 300, independent),
	]);
	expect(independent).toHaveBeenCalledTimes(2);
	expect(poll).toHaveBeenCalledOnce();
	gate.reject(new Error("runner failed"));
	await Promise.all([first, overlap]);
	const retry = vi.fn(async () => {});
	await peer.refreshProviderUsage(paths, 300, retry);
	expect(retry).toHaveBeenCalledOnce();
});

it("reuses a fresh poll until its age limit or a window reset", async () => {
	const paths = cachePaths(agentDir(), "one");
	mkdirSync(paths.dir, { recursive: true });
	const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
	const poll = vi.fn(async () => {});
	const seed = (windowEnd: number) => writeFileSync(paths.usage, JSON.stringify({
		writtenAt: 1000, snapshots: [{ spend: 0, quota: 1, windowStart: 0, windowEnd, asOf: 1000 }], modelLimitIds: {},
	}));
	seed(3000);
	await refreshProviderUsage(paths, 1, poll);
	expect(poll).not.toHaveBeenCalled();
	clock.mockReturnValue(2000);
	await refreshProviderUsage(paths, 1, poll);
	expect(poll).toHaveBeenCalledOnce();
	seed(2000);
	await refreshProviderUsage(paths, 300, poll);
	expect(poll).toHaveBeenCalledTimes(2);
});
