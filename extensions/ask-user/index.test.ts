import { describe, expect, it, vi } from "vitest";
import type { QuestionOutcome, QuestionSelectOptions } from "../../lib/components/ask-user.ts";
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

function selectWithOutcome(answer: string | undefined, outcome: QuestionOutcome) {
	return {
		hasUI: true,
		ui: {
			custom: vi.fn().mockResolvedValue(undefined),
			async select(_title: string, _choices: string[], options: QuestionSelectOptions) {
				options.onQuestionResult?.(outcome);
				return answer;
			},
		},
	};
}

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
		expect(result.details).not.toHaveProperty("question");
	});

	it("records shared choices and their voters without changing the model-facing tally", async () => {
		const tool = setup();
		const preset = "2. Stop — End the task";
		const tally = '{"counts":{"2. Stop — End the task":3}}';
		const ctx = selectWithOutcome(tally, {
			kind: "shared",
			choices: [
				{ answer: preset, optionIndex: 1, votes: [{ username: "Ava" }, { username: "Bo", note: "Archive first" }] },
				{ answer: preset, votes: [{ username: "Cai" }] },
			],
		});

		const result = await tool.execute("call-1", params, undefined, undefined, ctx);
		expect(result.content[0].text).toBe(tally);
		expect(result.details.answer).toBe(tally);
		expect(result.details.question).toEqual({
			title: params.title,
			outcome: {
				kind: "shared",
				choices: [
					{ answer: "Stop", optionIndex: 1, votes: [{ username: "Ava" }, { username: "Bo", note: "Archive first" }] },
					{ answer: preset, votes: [{ username: "Cai" }] },
				],
			},
		});
	});

	it("records a solo preset label and note without changing the model-facing answer", async () => {
		const tool = setup();
		const answer = "1. Continue\nAnnotation: Keep the draft.";
		const ctx = selectWithOutcome(answer, {
			kind: "solo", answer: "1. Continue", optionIndex: 0, note: "Keep the draft.",
		});

		const result = await tool.execute("call-1", params, undefined, undefined, ctx);
		expect(result.content[0].text).toBe(answer);
		expect(result.details.answer).toBe(answer);
		expect(result.details.question).toEqual({
			title: params.title,
			outcome: { kind: "solo", answer: "Continue", optionIndex: 0, note: "Keep the draft." },
		});
	});

	it("records cancellation when the selector reports an outcome", async () => {
		const tool = setup();
		const outcome = { kind: "cancelled" } as const;
		const ctx = selectWithOutcome(undefined, outcome);
		const result = await tool.execute("call-1", params, undefined, undefined, ctx);
		expect(result.content[0].text).toBe("User cancelled the selection.");
		expect(result.details.cancelled).toBe(true);
		expect(result.details.question).toEqual({ title: params.title, outcome });
	});

	it("returns cancellation when the user dismisses the prompt", async () => {
		const tool = setup();
		const ctx = { hasUI: true, ui: { custom: vi.fn().mockResolvedValue(null) } };
		const result = await tool.execute("call-1", params, undefined, undefined, ctx);
		expect(result.details).toEqual({ cancelled: true });
	});
});
