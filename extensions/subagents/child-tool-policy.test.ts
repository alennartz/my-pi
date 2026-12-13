import { describe, expect, it } from "vitest";
import { resolveChildToolPolicy } from './child-tool-policy.js';
import type { ChildToolPolicyInput } from './child-tool-policy.js';

function expectExactStableAllowlist(input: ChildToolPolicyInput, expected: string[]) {
	const first = resolveChildToolPolicy(input);
	const second = resolveChildToolPolicy(input);

	expect(first.excludeTools).toBeUndefined();
	expect(first.allowedTools).toBeDefined();
	expect(new Set(first.allowedTools)).toEqual(new Set(expected));
	expect(first.allowedTools!).toHaveLength(expected.length);
	expect(second).toEqual(first);
}

describe("resolveChildToolPolicy", () => {
	it("gives a default child no allowlist while excluding direct-user prompting", () => {
		expect(resolveChildToolPolicy({ kind: "default" })).toEqual({
			allowedTools: undefined,
			excludeTools: ["ask_user"],
		});
	});

	it("normalizes persona tools into one authoritative, deduplicated SDK allowlist", () => {
		expectExactStableAllowlist({
			kind: "persona",
			tools: ["read", "send", "respond", "send", "ask_user", "await_agents", "board_wait", "wait"],
		}, ["read", "board_read", "board_post", "wait"]);
	});

	it("keeps an empty persona restriction operational with only team board tools", () => {
		expectExactStableAllowlist({ kind: "persona", tools: [] }, ["board_read", "board_post", "wait"]);
	});

	it("preserves exactly the active extension and built-in fork tools while adding team board tools", () => {
		expectExactStableAllowlist({
			kind: "fork",
			parentActiveTools: ["read", "mcp__external__custom", "send", "ask_user", "send"],
		}, ["read", "mcp__external__custom", "board_read", "board_post", "wait"]);
	});
});
