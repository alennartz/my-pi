import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import type { AssistantMessage, AssistantMessageEvent, Message, Model, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import mockProvider from "./index.js";

const directories: string[] = [];
const sessions: AgentSession[] = [];

afterEach(() => {
	vi.useRealTimers();
	for (const session of sessions.splice(0)) {session.dispose();}
	for (const directory of directories.splice(0)) {rmSync(directory, { recursive: true, force: true });}
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "my-pi-mock-"));
	directories.push(dir);
	return dir;
}

async function providerFixture() {
	const dir = tempDir();
	const runtime = await ModelRuntime.create({
		modelsPath: null,
		authPath: join(dir, "auth.json"),
		modelsStore: new InMemoryModelsStore(),
		refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	function registerProvider(provider: Provider): void;
	function registerProvider(id: string, config: ProviderConfig): void;
	function registerProvider(provider: Provider | string, config?: ProviderConfig): void {
		if (typeof provider === "string") {registry.registerProvider(provider, config!);}
		else {registry.registerProvider(provider);}
	}
	mockProvider({ registerProvider } as ExtensionAPI);
	await registry.refresh({ allowNetwork: false });
	const model = registry.find("mock", "mock");
	if (!model) {throw new Error("mock/mock is not registered");}
	return { runtime, registry, model };
}

function user(content: string | Extract<Message, { role: "user" }>["content"]): Message {
	return { role: "user", content, timestamp: 1 };
}

async function response(
	runtime: ModelRuntime,
	model: Model<string>,
	messages: Message[],
	options?: SimpleStreamOptions,
): Promise<{ events: AssistantMessageEvent[]; message: AssistantMessage }> {
	const stream = runtime.streamSimple(model, { messages }, options);
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) {events.push(event);}
	return { events, message: await stream.result() };
}

function textOf(message: AssistantMessage): string {
	return message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}

function toolResult(call: Extract<AssistantMessage["content"][number], { type: "toolCall" }>): Message {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: 2,
	};
}

async function sessionFixture() {
	const cwd = tempDir();
	const agentDir = join(cwd, "agent");
	const settingsManager = SettingsManager.inMemory();
	const executed: string[] = [];
	const observed: string[] = [];
	const probe = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "mock_probe",
			label: "Probe",
			description: "Records a value.",
			parameters: Type.Object({ value: Type.String() }),
			async execute(_id, { value }) {
				executed.push(value);
				return { content: [{ type: "text" as const, text: value }], details: {} };
			},
		});
		pi.on("tool_call", (event) => {
			if (event.toolName === "mock_probe") {observed.push(String(event.input.value));}
		});
	};
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [mockProvider, probe],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		noTools: "builtin",
	});
	sessions.push(session);
	await session.bindExtensions({ mode: "print" });
	const model = session.modelRuntime.getModel("mock", "mock");
	if (!model) {throw new Error("mock/mock is not registered");}
	await session.setModel(model);
	return { session, executed, observed };
}

describe("mock chat provider", () => {
	it("registers a selectable chat model without external credentials", async () => {
		const { runtime, model } = await providerFixture();
		expect((await runtime.getAvailable("mock")).map((item) => item.id)).toContain("mock");
		expect(model.input).toEqual(expect.arrayContaining(["text", "image"]));
		expect(model.reasoning).toBe(true);
	});

	it("echoes plain text exactly, including whitespace and Unicode", async () => {
		const { runtime, model } = await providerFixture();
		const input = "  hello 🌻\nsecond line\n";
		const { message } = await response(runtime, model, [user(input)]);
		expect(message.stopReason).toBe("stop");
		expect(textOf(message)).toBe(input);
	});

	it("echoes the text parts of multimodal input in order", async () => {
		const { runtime, model } = await providerFixture();
		const { message } = await response(runtime, model, [user([
			{ type: "text", text: "first" },
			{ type: "image", mimeType: "image/png", data: "AA==" },
			{ type: "text", text: " second" },
		])]);
		expect(textOf(message)).toBe("first second");
	});

	it.each([
		"mock:",
		"mock:\ntext not-json",
		"mock:\ntool mock_probe {\"value\":\"safe\"}\nnext\nunknown directive",
		"mock:\ntool mock_probe [\"{bad json\"]",
		"mock:\ntext \"unreachable continuation\"\nnext\ntext \"later\"",
		"mock:\nwait -1",
		"mock:\nusage {\"input\":-1}",
		'mock:\ntool mock_probe {"value":"unsafe"}\nusage {"cost":null}',
		'mock:\ntool mock_probe {"value":"unsafe"}\nusage {"input":9007199254740991,"output":2}',
		'mock:\ntool mock_probe {"value":"unsafe"}\nusage {"cost":{"input":1e308,"output":1e308}}',
		"mock:\nerror \"failure\"\ntext \"too late\"",
	])("echoes an invalid scenario instead of emitting scripted output: %s", async (input) => {
		const { runtime, model } = await providerFixture();
		const { message } = await response(runtime, model, [user(input)]);
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: input }]);
	});

	it("streams ordered text, thinking, and tool calls with requested chunks", async () => {
		const { runtime, model } = await providerFixture();
		const input = [
			"mock:",
			'thinking ["checking", " now"]',
			'text ["Hello", " 🌍"]',
			String.raw`tool mock_probe ["{\"value\":", "\"first\"}"]`,
			'tool mock_probe {"value":"second"}',
		].join("\r\n");
		const { events, message } = await response(runtime, model, [user(input)]);
		expect(events[0]?.type).toBe("start");
		expect(events.at(-1)).toMatchObject({ type: "done", reason: "toolUse" });
		expect(events.filter((event) => event.type === "thinking_delta").map((event) => event.delta)).toEqual(["checking", " now"]);
		expect(events.filter((event) => event.type === "text_delta").map((event) => event.delta)).toEqual(["Hello", " 🌍"]);
		expect(events.filter((event) => event.type === "toolcall_delta").map((event) => event.delta)).toEqual([
			'{"value":', '"first"}', '{"value":"second"}',
		]);
		expect(events.filter((event) => "contentIndex" in event && (event.type.endsWith("_start") || event.type.endsWith("_end")))
			.map((event) => [event.type, "contentIndex" in event ? event.contentIndex : -1])).toEqual([
			["thinking_start", 0], ["thinking_end", 0],
			["text_start", 1], ["text_end", 1],
			["toolcall_start", 2], ["toolcall_end", 2],
			["toolcall_start", 3], ["toolcall_end", 3],
		]);
		expect(message.content).toMatchObject([
			{ type: "thinking", thinking: "checking now" },
			{ type: "text", text: "Hello 🌍" },
			{ type: "toolCall", name: "mock_probe", arguments: { value: "first" } },
			{ type: "toolCall", name: "mock_probe", arguments: { value: "second" } },
		]);
		const ids = message.content.filter((block) => block.type === "toolCall").map((block) => block.id);
		expect(new Set(ids).size).toBe(2);
	});

	it("accepts valid Unicode line separators in JSON strings", async () => {
		const { runtime, model } = await providerFixture();
		const value = "left\u2028middle\u2029right";
		const input = `mock:\ntext ${JSON.stringify(value)}\ntool mock_probe ${JSON.stringify({ value })}`;
		const { message } = await response(runtime, model, [user(input)]);
		expect(message.content).toMatchObject([
			{ type: "text", text: value },
			{ type: "toolCall", name: "mock_probe", arguments: { value } },
		]);
		const failure = await response(runtime, model, [user(`mock:\nerror ${JSON.stringify(value)}`)]);
		expect(failure.message).toMatchObject({ stopReason: "error", errorMessage: value });
	});

	it("defaults missing usage counts to zero", async () => {
		const { runtime, model } = await providerFixture();
		const { message } = await response(runtime, model, [user('mock:\nusage {}')]);
		expect(message.usage).toMatchObject({ cacheWrite1h: 0, reasoning: 0, imageOutput: 0 });
	});

	it("reports specified usage, cost, and stop reason", async () => {
		const { runtime, model } = await providerFixture();
		const { message } = await response(runtime, model, [user([
			"mock:",
			'text "partial"',
			'usage {"input":10,"output":4,"cacheRead":3,"cacheWrite":2,"reasoning":1,"cost":{"input":0.5,"output":0.25,"totalFromProvider":true}}',
			"stop length",
		].join("\n"))]);
		expect(message.stopReason).toBe("length");
		expect(message.usage).toMatchObject({
			input: 10, output: 4, cacheRead: 3, cacheWrite: 2, reasoning: 1, totalTokens: 19,
			cost: { input: 0.5, output: 0.25, total: 0.75, totalFromProvider: true },
		});
	});

	it("retains partial output when a scripted error ends the stream", async () => {
		const { runtime, model } = await providerFixture();
		const { events, message } = await response(runtime, model, [user('mock:\ntext "partial"\nerror "context_length_exceeded"')]);
		expect(textOf(message)).toBe("partial");
		expect(message).toMatchObject({ stopReason: "error", errorMessage: "context_length_exceeded" });
		expect(events.filter((event) => event.type === "done" || event.type === "error")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "error", reason: "error" });
	});

	it("honors payload replacements from Pi request instrumentation", async () => {
		const { runtime, model } = await providerFixture();
		const { message } = await response(runtime, model, [user("original")], {
			onPayload: () => ({ messages: [user('mock:\ntext "replacement"')] }),
		});
		expect(textOf(message)).toBe("replacement");
	});

	it("converts an onPayload failure into a terminal error", async () => {
		const { runtime, model } = await providerFixture();
		const { events, message } = await response(runtime, model, [user("input")], {
			onPayload: () => {throw new Error("payload rejected");},
		});
		expect(message).toMatchObject({ stopReason: "error", errorMessage: "payload rejected" });
		expect(events.at(-1)).toMatchObject({ type: "error", reason: "error" });
	});

	it("waits at the requested positions between streamed chunks and blocks", async () => {
		const { runtime, model } = await providerFixture();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const stream = runtime.streamSimple(model, { messages: [user('mock:\ntext ["A", 50, "B"]\nwait 100\ntext "C"')] });
		const iterator = stream[Symbol.asyncIterator]();
		expect((await iterator.next()).value?.type).toBe("start");
		expect((await iterator.next()).value?.type).toBe("text_start");
		expect((await iterator.next()).value).toMatchObject({ type: "text_delta", delta: "A" });
		let settled = false;
		const second = iterator.next().then((event) => {settled = true; return event;});
		await vi.advanceTimersByTimeAsync(49);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect((await second).value).toMatchObject({ type: "text_delta", delta: "B" });
		expect((await iterator.next()).value?.type).toBe("text_end");
		settled = false;
		const nextBlock = iterator.next().then((event) => {settled = true; return event;});
		await vi.advanceTimersByTimeAsync(99);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect((await nextBlock).value?.type).toBe("text_start");
		const remaining: AssistantMessageEvent[] = [];
		for (;;) {
			const next = await iterator.next();
			if (next.done) {break;}
			remaining.push(next.value);
		}
		expect(remaining).toContainEqual(expect.objectContaining({ type: "text_delta", delta: "C" }));
		expect((await stream.result()).stopReason).toBe("stop");
	});

	it("returns an aborted error for an already cancelled request", async () => {
		const { runtime, model } = await providerFixture();
		const controller = new AbortController();
		controller.abort();
		const { events, message } = await response(runtime, model, [user("input")], { signal: controller.signal });
		expect(message.stopReason).toBe("aborted");
		expect(message.errorMessage).toBeTruthy();
		expect(events.filter((event) => event.type === "done" || event.type === "error")).toHaveLength(1);
	});

	it("cancels while an asynchronous payload hook is pending", async () => {
		const { runtime, model } = await providerFixture();
		const controller = new AbortController();
		let entered!: () => void;
		const hookEntered = new Promise<void>((resolve) => {entered = resolve;});
		const stream = runtime.streamSimple(model, { messages: [user("input")] }, {
			signal: controller.signal,
			onPayload: () => {entered(); return new Promise(() => {});},
		});
		await hookEntered;
		controller.abort();
		expect((await stream.result()).stopReason).toBe("aborted");
	}, 3000);

	it("handles a payload hook that cancels and then rejects", async () => {
		const { runtime, model } = await providerFixture();
		const controller = new AbortController();
		const { message } = await response(runtime, model, [user("input")], {
			signal: controller.signal,
			onPayload: async () => {controller.abort(); throw new Error("late hook failure");},
		});
		expect(message.stopReason).toBe("aborted");
	});

	it("stops producing later blocks when a consumer cancels after a chunk", async () => {
		const { runtime, model } = await providerFixture();
		const controller = new AbortController();
		const stream = runtime.streamSimple(model, { messages: [user([
			"mock:",
			'text "ready"',
			'tool mock_probe {"value":"must not run"}',
			"wait 60000",
		].join("\n"))] }, { signal: controller.signal });
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) {
			events.push(event);
			if (event.type === "text_delta" && event.delta === "ready") {controller.abort();}
		}
		expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
		expect((await stream.result()).stopReason).toBe("aborted");
	}, 3000);

	it("aborts a paused stream without emitting its later chunks or tool calls", async () => {
		const { runtime, model } = await providerFixture();
		const controller = new AbortController();
		const stream = runtime.streamSimple(model, { messages: [user([
			"mock:",
			'text ["before", 60000, "after"]',
			'tool mock_probe {"value":"must not run"}',
		].join("\n"))] }, { signal: controller.signal });
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) {
			events.push(event);
			if (event.type === "text_delta" && event.delta === "before") {controller.abort();}
		}
		const message = await stream.result();
		expect(message.stopReason).toBe("aborted");
		expect(message.errorMessage).toBeTruthy();
		expect(textOf(message)).toBe("before");
		expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
		expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted" });
	}, 3000);

	it("keeps response progress within the originating conversation and supports replay", async () => {
		const { runtime, model } = await providerFixture();
		const a = user('mock:\ntool mock_probe {"value":"A"}\nnext\ntext "reply A"');
		const b = user('mock:\ntool mock_probe {"value":"B"}\nnext\ntext "reply B"');
		const [firstA, firstB] = await Promise.all([
			response(runtime, model, [a]),
			response(runtime, model, [b]),
		]);
		const callA = firstA.message.content.find((block) => block.type === "toolCall")!;
		const callB = firstB.message.content.find((block) => block.type === "toolCall")!;
		const contextA = [a, firstA.message, toolResult(callA)];
		const contextB = [b, firstB.message, toolResult(callB)];
		const [secondB, secondA, replayA] = await Promise.all([
			response(runtime, model, contextB),
			response(runtime, model, contextA),
			response(runtime, model, contextA),
		]);
		expect(textOf(secondA.message)).toBe("reply A");
		expect(textOf(secondB.message)).toBe("reply B");
		expect(textOf(replayA.message)).toBe("reply A");
		const fresh = await response(runtime, model, [...contextA, secondA.message, user("new input")]);
		expect(textOf(fresh.message)).toBe("new input");
	});

	it("advances only after the preceding tool batch has results", async () => {
		const { runtime, model } = await providerFixture();
		const prompt = user([
			"mock:",
			'tool mock_probe {"value":"first"}',
			'tool mock_probe {"value":"also first"}',
			"next",
			'tool mock_probe {"value":"second"}',
		].join("\n"));
		const failed = await response(runtime, model, [prompt], { onPayload: () => {throw new Error("failed");} });
		const retried = await response(runtime, model, [prompt, failed.message]);
		const calls = retried.message.content.filter((block) => block.type === "toolCall");
		expect(calls.map((call) => call.arguments.value)).toEqual(["first", "also first"]);
		const incomplete = await response(runtime, model, [prompt, failed.message, retried.message, toolResult(calls[0])]);
		expect(incomplete.message.content.filter((block) => block.type === "toolCall").map((call) => call.arguments.value))
			.toEqual(["first", "also first"]);
		const complete = await response(runtime, model, [prompt, failed.message, retried.message, ...calls.map(toolResult)]);
		expect(complete.message.content.filter((block) => block.type === "toolCall").map((call) => call.arguments.value))
			.toEqual(["second"]);
	});

	it("uses an empty follow-up after a scenario ends with a tool call", async () => {
		const { runtime, model } = await providerFixture();
		const prompt = user('mock:\ntool mock_probe {"value":"one"}');
		const first = await response(runtime, model, [prompt]);
		const call = first.message.content.find((block) => block.type === "toolCall")!;
		const followup = await response(runtime, model, [prompt, first.message, toolResult(call)]);
		expect(followup.message.stopReason).toBe("stop");
		expect(textOf(followup.message)).toBe("");
	});
});

describe("mock provider in a Pi session", () => {
	it("runs multiple tool calls and follow-up cycles through Pi and extension hooks", async () => {
		const { session, executed, observed } = await sessionFixture();
		await session.prompt([
			"mock:",
			'tool mock_probe {"value":"alpha"}',
			'tool mock_probe {"value":"beta"}',
			"next",
			'thinking "continuing"',
			'tool mock_probe {"value":"gamma"}',
			"next",
			'text "done"',
		].join("\n"));
		expect(executed.toSorted()).toEqual(["alpha", "beta", "gamma"]);
		expect(observed.toSorted()).toEqual(["alpha", "beta", "gamma"]);
		const results = session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(3);
		expect(results.every((message) => !message.isError)).toBe(true);
		const assistants = session.messages.filter((message) => message.role === "assistant");
		expect(textOf(assistants.at(-1))).toBe("done");
	});

	it("does not execute a valid early tool call when a later directive is invalid", async () => {
		const { session, executed } = await sessionFixture();
		const input = 'mock:\ntool mock_probe {"value":"unsafe"}\nnext\nnot-a-directive';
		await session.prompt(input);
		expect(executed).toEqual([]);
		const assistants = session.messages.filter((message) => message.role === "assistant");
		expect(textOf(assistants.at(-1)!)).toBe(input);
	});

	it("does not execute tool calls from a scripted error response", async () => {
		const { session, executed } = await sessionFixture();
		await session.prompt('mock:\ntool mock_probe {"value":"unsafe"}\nerror "fatal"');
		expect(executed).toEqual([]);
		const assistants = session.messages.filter((message) => message.role === "assistant");
		expect(assistants.at(-1)).toMatchObject({ stopReason: "error", errorMessage: "fatal" });
	});

	it("lets Pi reject invalid tool arguments without running the tool", async () => {
		const { session, executed } = await sessionFixture();
		await session.prompt('mock:\ntool mock_probe {}\nnext\ntext "finished"');
		expect(executed).toEqual([]);
		const results = session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(1);
		expect(results[0]?.isError).toBe(true);
		const assistants = session.messages.filter((message) => message.role === "assistant");
		expect(textOf(assistants.at(-1)!)).toBe("finished");
	});
});
