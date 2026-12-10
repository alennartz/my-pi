import { describe, expect, it } from "vitest";
import { parseQuotaAttachments } from "./attachments.js";
import type { JsonValue } from "@earendil-works/pi-ai";

function config(providers: Record<string, JsonValue>): string {
	return JSON.stringify({ providers });
}

describe("quota attachment configuration", () => {
	it("attaches usage policy to the actual pi provider ID and passes source settings through", () => {
		const result = parseQuotaAttachments(
			config({
				llmgateway: {
					bypassAllowed: false,
					lookaheadHours: 12,
					maxPollSeconds: 60,
					enforceHardCap: true,
					billingCycleAnchor: "2025-01-15T00:00:00Z",
				},
			}),
		);

		expect(result.warnings).toEqual([]);
		expect(result.attachments).toEqual([{
			providerId: "llmgateway",
			enabled: true,
			policy: {
				bypassAllowed: false,
				lookaheadHours: 12,
				maxPollSeconds: 60,
				enforceSoftCap: true,
				enforceHardCap: true,
			},
			settings: { billingCycleAnchor: "2025-01-15T00:00:00Z" },
		}]);
	});

	it("keeps disabled attachments in the resolved configuration", () => {
		const result = parseQuotaAttachments(config({ disabled: { enabled: false } }));

		expect(result.attachments).toHaveLength(1);
		expect(result.attachments[0]).toMatchObject({
			providerId: "disabled",
			enabled: false,
		});
	});

	it("drops malformed source entries with a warning while preserving valid provider IDs", () => {
		const result = parseQuotaAttachments(
			config({
				bad: "not-an-object",
				valid: {},
			}),
		);

		expect(result.attachments).toHaveLength(1);
		expect(result.attachments[0].providerId).toBe("valid");
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toMatch(/bad/);
	});
});
