import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadQuotaAttachments, parseQuotaAttachments } from "./attachments.js";
import { cachePaths } from "./config.js";
import type { JsonValue } from "@earendil-works/pi-ai";

function makeRaw(providers: Record<string, JsonValue>): string {
	return JSON.stringify({ providers });
}

// parseQuotaAttachments

describe("parseQuotaAttachments", () => {
	it("applies policy defaults when optional fields are absent", () => {
		const raw = makeRaw({ myProvider: {} });
		const { attachments, warnings } = parseQuotaAttachments(raw);

		expect(warnings).toHaveLength(0);
		expect(attachments).toHaveLength(1);
		const [attachment] = attachments;
		expect(attachment.providerId).toBe("myProvider");
		expect(attachment.enabled).toBe(true);
		expect(attachment.policy).toEqual({
			bypassAllowed: true,
			lookaheadHours: 6,
			maxPollSeconds: 300,
			enforceSoftCap: true,
			enforceHardCap: false,
		});
	});

	it("passes through explicit policy settings", () => {
		const raw = makeRaw({
			myProvider: {
				bypassAllowed: false,
				lookaheadHours: 12,
				maxPollSeconds: 60,
				enforceSoftCap: false,
				enforceHardCap: true,
			},
		});
		const { attachments } = parseQuotaAttachments(raw);
		expect(attachments[0].policy).toEqual({
			bypassAllowed: false,
			lookaheadHours: 12,
			maxPollSeconds: 60,
			enforceSoftCap: false,
			enforceHardCap: true,
		});
	});

	it("excludes policy fields and the legacy module from source settings", () => {
		const raw = makeRaw({
			myProvider: {
				module: "/legacy/source.ts",
				bypassAllowed: false,
				lookaheadHours: 12,
				maxPollSeconds: 60,
				enforceSoftCap: false,
				enforceHardCap: true,
				enabled: true,
				endpoint: "https://example.com",
				resourceGroup: "my-rg",
			},
		});
		const { attachments, warnings } = parseQuotaAttachments(raw);
		const { settings } = attachments[0];
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/myProvider.*module/i);

		expect(settings).toEqual({ endpoint: "https://example.com", resourceGroup: "my-rg" });
	});

	it.each([true, false, "false", 0, null])("resolves enforceSoftCap %j as a provider policy", (value) => {
		const { attachments } = parseQuotaAttachments(makeRaw({
			configured: { enforceSoftCap: value },
			other: {},
		}));
		expect(attachments[0].policy.enforceSoftCap).toBe(value !== false);
		expect(attachments[0].enabled).toBe(true);
		expect(attachments[0].settings).not.toHaveProperty("enforceSoftCap");
		expect(attachments[1].policy.enforceSoftCap).toBe(true);
	});

	it("accepts source settings without a module", () => {
		const raw = makeRaw({ noModule: { endpoint: "https://x.com" } });
		const { attachments, warnings } = parseQuotaAttachments(raw);
		expect(warnings).toHaveLength(0);
		expect(attachments).toHaveLength(1);
		expect(attachments[0].settings).toEqual({ endpoint: "https://x.com" });
	});

	it("drops an entry whose block is not an object with a warning", () => {
		const raw = makeRaw({ badBlock: "not-an-object", nullBlock: null, arrayBlock: [], valid: {} });
		const { attachments, warnings } = parseQuotaAttachments(raw);
		expect(attachments).toHaveLength(1);
		expect(attachments[0].providerId).toBe("valid");
		expect(warnings).toHaveLength(3);
	});

	it("returns warning and empty attachments on unparseable JSON", () => {
		const { attachments, warnings } = parseQuotaAttachments("{bad json{{");
		expect(attachments).toHaveLength(0);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/parse/i);
	});

	it("returns warning when providers field is missing or not an object", () => {
		const { attachments, warnings } = parseQuotaAttachments(JSON.stringify({ foo: 1 }));
		expect(attachments).toHaveLength(0);
		expect(warnings).toHaveLength(1);
	});

	it("preserves disabled attachments", () => {
		const raw = makeRaw({ myProvider: { enabled: false } });
		const { attachments } = parseQuotaAttachments(raw);
		expect(attachments).toHaveLength(1);
		expect(attachments[0].enabled).toBe(false);
	});
});

// loadQuotaAttachments

describe("loadQuotaAttachments", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-providers-test-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("returns empty attachments and no warnings when the file is missing", () => {
		const { attachments, warnings } = loadQuotaAttachments(
			path.join(tmpDir, "does-not-exist.json"),
		);
		expect(attachments).toHaveLength(0);
		expect(warnings).toHaveLength(0);
	});

	it("loads and parses an existing config file", () => {
		const configPath = path.join(tmpDir, "quota-providers.json");
		fs.writeFileSync(
			configPath,
			JSON.stringify({
				providers: {
					testProvider: { endpoint: "https://x.com" },
				},
			}),
		);

		const { attachments, warnings } = loadQuotaAttachments(configPath);
		expect(warnings).toHaveLength(0);
		expect(attachments).toHaveLength(1);
		expect(attachments[0].providerId).toBe("testProvider");
		expect(attachments[0].settings.endpoint).toBe("https://x.com");
	});
});

// cachePaths

describe("cachePaths", () => {
	it("returns usage and ledger paths nested under the provider cache directory", () => {
		const paths = cachePaths("/home/user/.pi/agent", "my-provider");
		const base = "/home/user/.pi/agent/cache/quota-providers/my-provider";
		expect(paths.dir).toBe(base);
		expect(paths.usage).toBe(path.join(base, "usage.json"));
		expect(paths.ledger).toBe(path.join(base, "ledger.jsonl"));
	});
});
