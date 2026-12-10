import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getOrCreateSessionTreeStore } from "../subagents/scoped-store.js";
import { refreshStatusline } from "./index.js";
import type { ProviderRecord } from "./index.js";
import { writeBypass } from "./lib/bypass.js";
import type { LedgerEntry, UsageSnapshot } from "./lib/types.js";

const day = 86_400_000;
const now = Date.UTC(2026, 0, 11, 12);
const dirs: string[] = [];

function snapshot(spend: number, overrides: Partial<UsageSnapshot> = {}): UsageSnapshot {
	return {
		spend,
		quota: 100,
		windowStart: now - 4 * day,
		windowEnd: now + 6 * day,
		asOf: now - 1000,
		...overrides,
	};
}

function status(
	snapshots: UsageSnapshot[],
	options: {
		modelId?: string;
		modelLimitIds?: Record<string, string[]>;
		ledger?: LedgerEntry[];
		bypass?: boolean;
	} = {},
): string | undefined {
	const dir = mkdtempSync(join(tmpdir(), "quota-status-"));
	dirs.push(dir);
	const paths = { dir, usage: join(dir, "usage.json"), ledger: join(dir, "ledger.jsonl") };
	writeFileSync(paths.usage, JSON.stringify({ writtenAt: now, snapshots, modelLimitIds: options.modelLimitIds ?? {} }));
	if (options.ledger) {writeFileSync(paths.ledger, options.ledger.map((entry) => JSON.stringify(entry)).join("\n"));}
	const record: ProviderRecord = {
		id: "test", modulePath: "", configPath: "", paths, hasUsageSeam: true,
		policy: { bypassAllowed: true, lookaheadHours: 0, maxPollSeconds: 300, enforceSoftCap: true, enforceHardCap: false },
	};
	const setStatus = vi.fn((_key: string, _line: string | undefined) => {});
	const sessionManager = { getCwd: () => dir };
	const ctx = { hasUI: true, ui: { setStatus }, sessionManager, model: { id: options.modelId ?? "standard" } };
	if (options.bypass) {writeBypass(getOrCreateSessionTreeStore(sessionManager), true);}
	refreshStatusline(record, ctx as unknown as ExtensionContext);
	expect(setStatus).toHaveBeenCalledWith("quota-providers", expect.anything());
	return setStatus.mock.calls.at(-1)?.[1];
}

function hasColor(text: string, ansiColor: number): boolean {
	return [`\u001b[3${ansiColor}m`, `\u001b[9${ansiColor}m`].some((code) => text.includes(code));
}

function rawBar(line: string): string {
	const match = line.match(/\[(?![0-9;]*m)([^\]]+)\]/);
	expect(match).not.toBeNull();
	return match![1];
}

function bar(line: string): string {
	return stripVTControlCharacters(rawBar(line));
}

function frameColors(line: string): string[] {
	const colors: string[] = [];
	let foreground = "default";
	for (let i = 0; i < line.length; i++) {
		if (line[i] === "\u001b" && line[i + 1] === "[") {
			const end = line.indexOf("m", i + 2);
			if (end < 0) {throw new Error("Malformed ANSI color sequence");}
			const code = line.slice(i + 2, end);
			if (code === "0" || code === "39") {foreground = "default";}
			else if (/^(?:3[0-7]|9[0-7])$/.test(code) || code.startsWith("38;")) {foreground = code;}
			i = end;
		} else if (line[i] === "[" || line[i] === "]") {colors.push(foreground);}
	}
	return colors;
}

beforeEach(() => {
	vi.spyOn(Date, "now").mockReturnValue(now);
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe("refreshStatusline", () => {
	it("does not throw when an embedding host supplies a partial UI context", () => {
		expect(() => refreshStatusline(undefined, { hasUI: true, ui: {} } as ExtensionContext)).not.toThrow();
	});

	it.each([
		[0, "blue", 4],
		[19.99, "blue", 4],
		[20, "green", 2],
		[40, "green", 2],
		[40.01, "yellow", 3],
		[69.99, "yellow", 3],
		[70, "red", 1],
		[100, "red", 1],
		[120, "red", 1],
	])("shows %s of a 40%% pace window in %s", (spend, _name, ansiColor) => {
		const line = status([snapshot(spend)])!;
		const colored = spend === 0 ? line.slice(line.indexOf("]") + 1) : rawBar(line);
		expect(hasColor(colored, ansiColor)).toBe(true);
		const visible = stripVTControlCharacters(line);
		expect(visible.startsWith("[")).toBe(true);
		expect(visible.endsWith(`$${Number.isInteger(spend) ? spend : spend.toFixed(2)}/$100`)).toBe(true);
	});

	it.each([[25, 3], [60, 1]] as const)("adjusts the warning bands when pace moves to 20%%", (spend, ansiColor) => {
		const line = status([snapshot(spend, { windowStart: now - 2 * day, windowEnd: now + 8 * day })])!;
		expect(hasColor(rawBar(line), ansiColor)).toBe(true);
	});

	it("places the pace marker and usage within a 25-cell bar", () => {
		const below = bar(status([snapshot(10)])!);
		const above = bar(status([snapshot(75, { windowStart: now - 2 * day, windowEnd: now + 8 * day })])!);
		const width = visibleWidth(below) - 1;
		expect(width).toBe(25);
		expect(visibleWidth(above) - 1).toBe(width);
		for (const [display, pace, usage] of [[below, 0.4, 0.1], [above, 0.2, 0.75]] as const) {
			expect(display.match(/│/g)).toHaveLength(1);
			expect(Math.abs(display.indexOf("│") - pace * width)).toBeLessThanOrEqual(1);
			const cells = display.replace("│", "");
			const filled = cells[0];
			expect(filled).not.toBe(cells.at(-1));
			expect(Math.abs(cells.split(filled).length - 1 - usage * width)).toBeLessThanOrEqual(1);
		}
	});

	it("uses the same color for both brackets, including within styled text", () => {
		const line = status([snapshot(30)])!;
		for (const display of [line, `\u001b[31m${line}`]) {
			const colors = frameColors(display);
			expect(colors).toHaveLength(2);
			expect(colors[0]).toBe(colors[1]);
		}
	});

	it("clamps the bar at its ends without hiding the actual spend", () => {
		const start = bar(status([snapshot(0, { windowStart: now + day })])!);
		const end = bar(status([snapshot(0, { windowEnd: now + 1 })])!);
		const over = status([snapshot(125)])!;
		const full = bar(over);
		expect(start.startsWith("│")).toBe(true);
		expect(end.endsWith("│")).toBe(true);
		expect(new Set(full.replace("│", "")).size).toBe(1);
		expect(visibleWidth(full)).toBe(visibleWidth(start));
		expect(stripVTControlCharacters(over)).toContain("$125/$100");
	});

	it("uses the first applicable limit and includes local ledger spend", () => {
		const snapshots = [snapshot(20), snapshot(30, { limitId: "pool", quota: 40 })];
		const options = {
			modelLimitIds: { premium: ["pool"] },
			ledger: [
				{ timestamp: now - 500, cost: 5, quotaLimitIds: ["pool"] },
				{ timestamp: now - 500, cost: 9, quotaLimitIds: ["other"] },
				{ timestamp: now - 2000, cost: 100, quotaLimitIds: ["pool"] },
			],
		};
		expect(stripVTControlCharacters(status(snapshots, { ...options, modelId: "premium" })!)).toContain("$35/$40");
		expect(stripVTControlCharacters(status(snapshots, options)!)).toContain("$34/$100");
	});

	it("retains cap and bypass indicators after the bar", () => {
		const bypassed = stripVTControlCharacters(status([snapshot(60)], { bypass: true })!);
		const hard = stripVTControlCharacters(status([snapshot(120)], { bypass: true })!);
		for (const line of [bypassed, hard]) {expect(line.startsWith("[")).toBe(true);}
		expect(bypassed).toContain("bypassed");
		expect(bypassed.endsWith("$60/$100")).toBe(true);
		expect(hard).toContain("HARD CAP");
		expect(hard.endsWith("$120/$100")).toBe(true);
	});

	it("reports an unavailable pace instead of drawing a misleading bar", () => {
		const line = stripVTControlCharacters(status([snapshot(0, { quota: 0 })])!);
		expect(line).toContain("pace unavailable");
		expect(line).toContain("$0/$0");
		expect(line).not.toContain("[");
	});
});
