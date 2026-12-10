import {
	existsSync,
	readFileSync,
	rmSync,
	mkdtempSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const directory = import.meta.dirname;
const RUNNER_PATH = join(directory, "runner.mjs");
const SOURCE_PATH = join(directory, "test", "fake-quota-source.ts");

function runRunner(args: string[]) {
	return spawnSync(process.execPath, [RUNNER_PATH, ...args], {
		encoding: "utf8",
		timeout: 30_000,
	});
}

describe("quota runner usage source contract", () => {
	it("writes snapshots and model-limit membership together", () => {
		const root = mkdtempSync(join(tmpdir(), "quota-runner-source-"));
		const config = join(root, "quota-providers.json");
		const cache = join(root, "usage.json");
		const ledger = join(root, "ledger.jsonl");
		writeFileSync(ledger, `${JSON.stringify({ timestamp: 8000, cost: 1 })}\n${JSON.stringify({ timestamp: 9500, cost: 2 })}\n`, "utf8");
		writeFileSync(config, JSON.stringify({
			providers: {
				llmgateway: { enabled: true },
			},
		}), "utf8");

		try {
			const result = runRunner([
				"usage",
				"--module", SOURCE_PATH,
				"--impl", "llmgateway",
				"--config", config,
				"--cache", cache,
				"--ledger", ledger,
			]);

			expect(result.status).toBe(0);
			expect(existsSync(cache)).toBe(true);
			expect(JSON.parse(readFileSync(cache, "utf8"))).toMatchObject({
				snapshots: [{ limitId: "monthly", spend: 12, quota: 100 }],
				modelLimitIds: { "premium-model": ["monthly", "premium-weekly"] },
			});
			expect(readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
				{ timestamp: 9500, cost: 2 },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("passes source settings but not policy or the ignored legacy module", () => {
		const root = mkdtempSync(join(tmpdir(), "quota-runner-settings-"));
		const config = join(root, "quota-providers.json");
		const cache = join(root, "usage.json");
		const ledger = join(root, "ledger.jsonl");
		const source = join(root, "source.js");
		writeFileSync(source, `export default {
			async getUsage({ settings }) {
			const keys = Object.keys(settings);
			if (keys.length !== 1 || keys[0] !== "budget") throw new Error("unexpected source settings");
			return {
				snapshots: [{ spend: settings.budget.amount, quota: 100, windowStart: 0, windowEnd: 4102444800000, asOf: 0 }],
				modelLimitIds: {},
			};
			},
		};\n`);
		writeFileSync(config, JSON.stringify({ providers: { test: {
			module: "/missing/legacy-source.ts",
			enabled: true,
			bypassAllowed: false,
			lookaheadHours: 12,
			maxPollSeconds: 60,
			enforceSoftCap: false,
			enforceHardCap: true,
			budget: { amount: 42 },
		} } }));

		try {
			const result = runRunner([
				"usage", "--module", source, "--impl", "test", "--config", config,
				"--cache", cache, "--ledger", ledger,
			]);
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(readFileSync(cache, "utf8")).snapshots[0].spend).toBe(42);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
