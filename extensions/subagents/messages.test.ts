import { describe, expect, it } from "vitest";
import { serializeAgentComplete, serializeGroupComplete, serializeAgentTorndown, serializeGroupTorndown } from './messages.js';
import type { AgentCompleteData } from './messages.js';

describe("serializeAgentComplete", () => {
	it("includes session_id attribute and resurrect hint when sessionId is present (idle)", () => {
		const xml = serializeAgentComplete({
			id: "scout-1",
			status: "idle",
			output: "all done",
			sessionId: "3adc73ee-27b3-420d-bc9f-73f37c244e2f",
		});
		expect(xml).toContain('session_id="3adc73ee-27b3-420d-bc9f-73f37c244e2f"');
		expect(xml).toContain("<hint>");
		expect(xml).toContain("resurrect tool");
		expect(xml).toContain("all done");
	});

	it("points an errored agent at a retry, not at resurrection", () => {
		const xml = serializeAgentComplete({
			id: "scout-1",
			status: "errored",
			error: "boom",
			sessionId: "abc-123",
		});
		expect(xml).toContain('status="errored"');
		expect(xml).toContain("<error>boom</error>");
		expect(xml).toContain('session_id="abc-123"');
		expect(xml).toContain("mention it with board_post to retry");
		expect(xml).not.toContain("resurrect tool");
	});

	it("includes session_id and the resurrect hint on dead status", () => {
		const xml = serializeAgentComplete({
			id: "scout-1",
			status: "dead",
			error: "boom",
			sessionId: "abc-123",
		});
		expect(xml).toContain('status="dead"');
		expect(xml).toContain('session_id="abc-123"');
		expect(xml).toContain("resurrect tool");
	});

	it("omits session_id and hint when sessionId is absent", () => {
		const xml = serializeAgentComplete({
			id: "scout-1",
			status: "idle",
			output: "done",
		});
		expect(xml).not.toContain("session_id=");
		expect(xml).not.toContain("<hint>");
	});
});

describe("serializeGroupComplete", () => {
	const usage = { input: "1k", output: "500", cost: "$0.0010" };

	it("emits session_id per agent and exactly one <hint> per envelope", () => {
		const data = {
			agents: [
				{ id: "scout-1", status: "idle" as const, sessionId: "uuid-1" },
				{ id: "impl-1", status: "idle" as const, sessionId: "uuid-2" },
			] satisfies AgentCompleteData[],
			usage,
		};
		const xml = serializeGroupComplete(data);
		expect(xml).toContain('session_id="uuid-1"');
		expect(xml).toContain('session_id="uuid-2"');
		const hintCount = (xml.match(/<hint>/g) ?? []).length;
		expect(hintCount).toBe(1);
		// hint appears before the usage line
		expect(xml.indexOf("<hint>")).toBeLessThan(xml.indexOf("<usage"));
	});

	it("omits hint when no agent has a sessionId", () => {
		const xml = serializeGroupComplete({
			agents: [{ id: "scout-1", status: "idle" as const }],
			usage,
		});
		expect(xml).not.toContain("session_id=");
		expect(xml).not.toContain("<hint>");
	});

	it("includes hint when at least one agent has a sessionId", () => {
		const xml = serializeGroupComplete({
			agents: [
				{ id: "a", status: "errored" as const, error: "x" },
				{ id: "b", status: "idle" as const, sessionId: "uuid-x" },
			] satisfies AgentCompleteData[],
			usage,
		});
		expect(xml).toContain('session_id="uuid-x"');
		expect((xml.match(/<hint>/g) ?? []).length).toBe(1);
	});
});

describe("serializeAgentTorndown", () => {
	it("emits <agent_torn_down> envelope distinct from <agent_idle>", () => {
		const xml = serializeAgentTorndown({ id: "scout-1", status: "idle", sessionId: "uuid-1" });
		expect(xml).toContain("<agent_torn_down");
		expect(xml).toContain("</agent_torn_down>");
		expect(xml).not.toContain("<agent_idle");
	});

	it("never reports the agent's last output or error", () => {
		const idle = serializeAgentTorndown({ id: "scout-1", status: "idle", output: "all done", sessionId: "uuid-1" });
		const errored = serializeAgentTorndown({ id: "scout-1", status: "errored", error: "boom", sessionId: "uuid-1" });
		const dead = serializeAgentTorndown({ id: "scout-1", status: "dead", error: "gone", sessionId: "uuid-1" });
		for (const xml of [idle, errored, dead]) {
			expect(xml).not.toContain("all done");
			expect(xml).not.toContain("boom");
			expect(xml).not.toContain("gone");
			expect(xml).not.toContain("<output>");
			expect(xml).not.toContain("<error>");
			expect(xml).toContain('session_id="uuid-1"');
			expect(xml).toContain("<hint>");
			expect(xml).toContain("resurrect tool");
		}
		expect(idle).toContain('status="idle"');
		expect(errored).toContain('status="errored"');
		expect(dead).toContain('status="dead"');
	});

	it("omits hint when no sessionId is present", () => {
		const xml = serializeAgentTorndown({ id: "scout-1", status: "idle" });
		expect(xml).not.toContain("session_id=");
		expect(xml).not.toContain("<hint>");
	});
});

describe("serializeGroupTorndown", () => {
	const usage = { input: "1k", output: "500", cost: "$0.0010" };

	it("emits <group_torn_down> envelope distinct from <group_complete>", () => {
		const xml = serializeGroupTorndown({
			agents: [{ id: "a", status: "idle" as const, sessionId: "uuid-1" }],
			usage,
		});
		expect(xml).toContain("<group_torn_down>");
		expect(xml).toContain("</group_torn_down>");
		expect(xml).not.toContain("<group_complete>");
	});

	it("renders slim self-closing entries with no output bodies", () => {
		const xml = serializeGroupTorndown({
			agents: [
				{ id: "a", status: "idle" as const, output: "out-a", sessionId: "uuid-1" },
				{ id: "b", status: "idle" as const, output: "out-b", sessionId: "uuid-2" },
			] satisfies AgentCompleteData[],
			usage,
		});
		expect(xml).toContain('<agent id="a" status="idle" session_id="uuid-1" />');
		expect(xml).toContain('<agent id="b" status="idle" session_id="uuid-2" />');
		expect(xml).not.toContain("out-a");
		expect(xml).not.toContain("out-b");
		expect(xml).not.toContain("<output>");
		expect((xml.match(/<hint>/g) ?? []).length).toBe(1);
		expect(xml).toContain("<usage");
	});

	it("renders slim self-closing entries for agents torn down before they notified", () => {
		const xml = serializeGroupTorndown({
			agents: [
				{ id: "a", status: "idle" as const, output: "already-seen", sessionId: "uuid-1" },
				{ id: "b", status: "idle" as const, output: "never-notified", sessionId: "uuid-2" },
				{ id: "c", status: "errored" as const, error: "crashed", sessionId: "uuid-3" },
			] satisfies AgentCompleteData[],
			usage,
		});
		expect(xml).toContain('<agent id="a" status="idle" session_id="uuid-1" />');
		expect(xml).toContain('<agent id="b" status="idle" session_id="uuid-2" />');
		expect(xml).toContain('<agent id="c" status="errored" session_id="uuid-3" />');
		expect(xml).not.toContain("already-seen");
		expect(xml).not.toContain("never-notified");
		expect(xml).not.toContain("crashed");
		expect(xml).not.toContain("<output>");
		expect(xml).not.toContain("<error>");
	});

	it("omits hint when no agent has a sessionId", () => {
		const xml = serializeGroupTorndown({
			agents: [{ id: "a", status: "idle" as const }],
			usage,
		});
		expect(xml).not.toContain("session_id=");
		expect(xml).not.toContain("<hint>");
	});
});
