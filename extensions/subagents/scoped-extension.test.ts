import { describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import type { AgentPath } from "./agent-path.js";
import type { AgentSessionRegistry } from "./agent-session-registry.js";
import { createSubagentsExtension } from './scoped-extension.js';
import type { SubagentScope } from './scoped-extension.js';
import type { BoardPort } from "./team-board.js";

const ALL_TOOLS = [
	"list_models",
	"subagent",
	"fork",
	"board_read",
	"board_post",
	"check_status",
	"teardown",
	"resurrect",
	"wait",
	"interrupt",
];

function sortedNames(names: readonly string[]): string[] {
	return [...names].sort((left, right) => left.localeCompare(right));
}

function makePi() {
	return { registerTool: vi.fn() };
}

const registry = {} as AgentSessionRegistry;

function childScope(path: AgentPath = ["worker"]): SubagentScope {
	return {
		kind: "child",
		registry,
		path,
		identity: {
			id: path.at(-1) ?? "worker",
			task: "do the work",
		},
		uplink: {} as BoardPort,
	};
}

describe("createSubagentsExtension root scope", () => {
	it("treats empty optional parameters as omission via prepareArguments", async () => {
		const pi = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);

		const tools = pi.registerTool.mock.calls.map(([tool]) => tool);
		const teardown = tools.find((tool) => tool.name === "teardown");
		expect(teardown).toBeDefined();
		// The empty-string failure mode: committed-but-empty equals omitted.
		expect(teardown!.prepareArguments({ agent: "" })).toEqual({});
		expect(teardown!.prepareArguments({ agent: "worker" })).toEqual({ agent: "worker" });
		expect(teardown!.prepareArguments({})).toEqual({});

		// Optional arrays: empty array equals omission too.
		const wait = tools.find((tool) => tool.name === "wait");
		expect(wait).toBeDefined();
		expect(wait!.prepareArguments({ agents: [] })).toEqual({});
		expect(Check(wait.parameters, { agents: "all" })).toBe(true);
		expect(Check(wait.parameters, { agents: ["worker"] })).toBe(true);
		expect(Check(wait.parameters, { agents: "worker" })).toBe(false);

		// Nested optional item fields are cleaned as well.
		const subagent = tools.find((tool) => tool.name === "subagent");
		expect(subagent).toBeDefined();
		expect(
			subagent!.prepareArguments({ agents: [{ id: "a", task: "t", agent: "", model: "" }] }),
		).toEqual({ agents: [{ id: "a", task: "t" }] });
	});

	it("registers the complete subagents tool surface for a root session", async () => {
		const pi = makePi();
		const factory = createSubagentsExtension({ kind: "root" });

		await factory(pi as any);

		const tools = pi.registerTool.mock.calls.map(([tool]) => tool);
		const names = tools.map((tool) => tool.name);
		expect(sortedNames(names)).toEqual(sortedNames(ALL_TOOLS));
		const wait = tools.find((tool) => tool.name === "wait");
		expect(Check(wait.outputSchema, { reason: "refused", agents: [], interrupted: true, error: "Cannot wait" })).toBe(true);
		expect(Check(wait.outputSchema, { reason: "refused", agents: [], interrupted: "true" })).toBe(false);
	});

	it("waits for session_start instead of constructing state early", async () => {
		const pi = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const subagent = pi.registerTool.mock.calls
			.map(([tool]) => tool)
			.find((tool) => tool.name === "subagent");
		const controller = new AbortController();
		const pending = subagent!.execute(
			"call",
			{ agents: [{ id: "worker", task: "work" }] },
			controller.signal,
			undefined,
			{},
		);
		controller.abort();

		await expect(pending).rejects.toThrow(/cancel/i);
	});

	it("serializes lifecycle tools so a same-turn post cannot outrun a spawn", async () => {
		const pi = makePi();
		await createSubagentsExtension({ kind: "root" })(pi as any);
		const tools = pi.registerTool.mock.calls.map(([tool]) => tool);

		for (const name of ["subagent", "fork", "resurrect", "board_post", "wait"]) {
			expect(tools.find((tool) => tool.name === name)?.executionMode).toBe("sequential");
		}
	});

	it("keeps root scope independent from process-wide parent-link state", async () => {
		const previous = process.env.PI_PARENT_LINK;
		process.env.PI_PARENT_LINK = JSON.stringify({ id: "stale-child", tools: ["send"] });
		try {
			const pi = makePi();
			await createSubagentsExtension({ kind: "root" })(pi as any);
			const names = pi.registerTool.mock.calls.map(([tool]) => tool.name);
			expect(sortedNames(names)).toEqual(sortedNames(ALL_TOOLS));
		} finally {
			if (previous === undefined) {delete process.env.PI_PARENT_LINK;}
			else {process.env.PI_PARENT_LINK = previous;}
		}
	});
});

describe("createSubagentsExtension child scope", () => {
	it("registers the same tool definitions for a child; SDK policy decides availability", async () => {
		const pi = makePi();
		await createSubagentsExtension(childScope(["researcher", "worker"]))(pi as any);

		const names = pi.registerTool.mock.calls.map(([tool]) => tool.name);
		expect(sortedNames(names)).toEqual(sortedNames(ALL_TOOLS));
	});

	it("does not share mutable registrations between independently constructed scopes", async () => {
		const first = makePi();
		const second = makePi();
		const firstFactory = createSubagentsExtension(childScope(["left", "worker"]));
		const secondFactory = createSubagentsExtension(childScope(["right", "worker"]));

		await firstFactory(first as any);
		await secondFactory(second as any);

		const firstNames = first.registerTool.mock.calls.map(([tool]) => tool.name);
		const secondNames = second.registerTool.mock.calls.map(([tool]) => tool.name);
		expect(sortedNames(firstNames)).toEqual(sortedNames(ALL_TOOLS));
		expect(sortedNames(secondNames)).toEqual(sortedNames(ALL_TOOLS));
	});
});
