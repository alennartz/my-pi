import { describe, expect, it, vi } from "vitest";
import askUser from "./index.ts";

function setup() {
	const registerTool = vi.fn();
	askUser({
		registerTool,
		on: (_event: string, handler: (event: unknown, ctx: { hasUI: boolean }) => void) => {
			handler({}, { hasUI: true });
		},
	} as any);
	return registerTool.mock.calls[0][0];
}

const params = {
	title: "Choose",
	options: [{ label: "Continue" }, { label: "Stop", description: "End the task" }],
};

describe("ask_user tool", () => {
	it("marks itself model-only and refuses execution without UI", async () => {
		const tool = setup();
		expect(tool.exposure).toBe("model-only");
		await expect(tool.execute("call-1", params, undefined, undefined, { hasUI: false }))
			.rejects.toThrow("ask_user requires an interactive terminal.");
	});

	it("returns a selection and its annotation from the terminal UI", async () => {
		const tool = setup();
		const ctx = {
			hasUI: true,
			ui: { custom: vi.fn().mockResolvedValue({ label: "Stop", index: 1, annotation: "Done" }) },
		};
		const result = await tool.execute("call-1", params, undefined, undefined, ctx);
		expect(result.details).toEqual({ label: "Stop", index: 1, annotation: "Done" });
		expect(result.content[0].text).toContain("Annotation: Done");
	});

	it.each([
		"2. Stop — End the task",
		"2. Stop — End the task\nAnnotation: Archive the draft first.",
		"  Pause and ask again tomorrow.\nKeep the draft.  ",
		'{ "counts": { "Stop": 2 }, "annotations": { "reviewer": "Archive the draft first." } }',
	])("passes the selector answer through unchanged: %j", async (answer) => {
		const tool = setup();
		const ctx = {
			hasUI: true,
			ui: { custom: vi.fn().mockResolvedValue(undefined), select: vi.fn().mockResolvedValue(answer) },
		};
		const result = await tool.execute("call-1", params, undefined, undefined, ctx);
		expect(result.content[0].text).toBe(answer);
		expect(result.details.answer).toBe(answer);
	});

	it("returns cancellation when the user dismisses the prompt", async () => {
		const tool = setup();
		const ctx = { hasUI: true, ui: { custom: vi.fn().mockResolvedValue(null) } };
		const result = await tool.execute("call-1", params, undefined, undefined, ctx);
		expect(result.details).toEqual({ cancelled: true });
	});
});
