import type { Message, Usage } from "@earendil-works/pi-ai";

type Chunk = string | number;
type ContentAction = { kind: "text" | "thinking"; chunks: Chunk[] };
type ToolAction = { kind: "tool"; name: string; chunks: Chunk[] };
type Action = ContentAction | ToolAction | { kind: "wait"; milliseconds: number };
type SuccessReason = "stop" | "length" | "toolUse";

export type Response = {
	actions: Action[];
	usage: Usage;
	reason: SuccessReason | "error" | "aborted";
	errorMessage?: string;
};

type Draft = {
	actions: Action[];
	usage?: Usage;
	stop?: SuccessReason;
	failure?: { reason: "error" | "aborted"; message: string };
	directives: number;
};

const MAX_DELAY = 2_147_483_647;
const COUNT_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "imageOutput", "totalTokens"] as const;
const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite", "total", "totalFromProvider"] as const;

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function delay(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DELAY;
}

function chunks(value: unknown): Chunk[] | undefined {
	if (typeof value === "string") {return [value];}
	if (!Array.isArray(value) || !value.some((part) => typeof part === "string")) {return undefined;}
	if (!value.every((part) => typeof part === "string" || delay(part))) {return undefined;}
	return value;
}

function toolChunks(value: unknown): Chunk[] | undefined {
	if (record(value)) {return [JSON.stringify(value)];}
	if (!Array.isArray(value)) {return undefined;}
	const parts = chunks(value);
	if (!parts) {return undefined;}
	const raw = parts.filter((part) => typeof part === "string").join("");
	try {
		if (!record(JSON.parse(raw))) {return undefined;}
	} catch {
		return undefined;
	}
	return parts;
}

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheWrite1h: 0,
		reasoning: 0,
		imageOutput: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function usage(value: unknown): Usage | undefined {
	if (!record(value) || Object.keys(value).some((key) => !COUNT_KEYS.includes(key as typeof COUNT_KEYS[number]) && key !== "cost")) {
		return undefined;
	}
	for (const key of COUNT_KEYS) {
		const count = value[key];
		if (count !== undefined && (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)) {return undefined;}
	}
	const rawCost = value.cost === undefined ? {} : value.cost;
	if (!record(rawCost) || Object.keys(rawCost).some((key) => !COST_KEYS.includes(key as typeof COST_KEYS[number]))) {return undefined;}
	for (const key of COST_KEYS) {
		const amount = rawCost[key];
		if (amount === undefined) {continue;}
		if (key === "totalFromProvider") {
			if (typeof amount !== "boolean") {return undefined;}
		} else if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {return undefined;}
	}
	const input = (value.input as number | undefined) ?? 0;
	const output = (value.output as number | undefined) ?? 0;
	const cacheRead = (value.cacheRead as number | undefined) ?? 0;
	const cacheWrite = (value.cacheWrite as number | undefined) ?? 0;
	const costInput = (rawCost.input as number | undefined) ?? 0;
	const costOutput = (rawCost.output as number | undefined) ?? 0;
	const costRead = (rawCost.cacheRead as number | undefined) ?? 0;
	const costWrite = (rawCost.cacheWrite as number | undefined) ?? 0;
	const totalTokens = (value.totalTokens as number | undefined) ?? input + output + cacheRead + cacheWrite;
	const totalCost = (rawCost.total as number | undefined) ?? costInput + costOutput + costRead + costWrite;
	if (!Number.isSafeInteger(totalTokens) || !Number.isFinite(totalCost)) {return undefined;}
	const cost: Usage["cost"] = { input: costInput, output: costOutput, cacheRead: costRead, cacheWrite: costWrite, total: totalCost };
	if (typeof rawCost.totalFromProvider === "boolean") {cost.totalFromProvider = rawCost.totalFromProvider;}
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cacheWrite1h: (value.cacheWrite1h as number | undefined) ?? 0,
		reasoning: (value.reasoning as number | undefined) ?? 0,
		imageOutput: (value.imageOutput as number | undefined) ?? 0,
		cost,
	};
}

function emptyDraft(): Draft {
	return { actions: [], directives: 0 };
}

function finish(draft: Draft): Response {
	const response: Response = {
		actions: draft.actions,
		usage: draft.usage ?? emptyUsage(),
		reason: draft.failure?.reason ?? draft.stop ?? (draft.actions.some((action) => action.kind === "tool") ? "toolUse" : "stop"),
	};
	if (draft.failure) {response.errorMessage = draft.failure.message;}
	return response;
}

function parseScenario(input: string): Response[] | undefined {
	const lines = input.split(/\r?\n/);
	if (lines[0] !== "mock:") {return undefined;}
	const responses: Response[] = [];
	let current = emptyDraft();
	try {
		for (const raw of lines.slice(1)) {
			const line = raw.trim();
			if (!line) {continue;}
			if (current.failure) {return undefined;}
			if (line === "next") {
				if (current.directives === 0 || !current.actions.some((action) => action.kind === "tool")) {return undefined;}
				responses.push(finish(current));
				current = emptyDraft();
				continue;
			}
			current.directives++;
			const contentMatch = /^(text|thinking)\s+(.+)$/s.exec(line);
			if (contentMatch) {
				const parts = chunks(JSON.parse(contentMatch[2]));
				if (!parts) {return undefined;}
				current.actions.push({ kind: contentMatch[1] as "text" | "thinking", chunks: parts });
				continue;
			}
			const toolMatch = /^tool\s+(\S+)\s+(.+)$/s.exec(line);
			if (toolMatch) {
				const parts = toolChunks(JSON.parse(toolMatch[2]));
				if (!parts) {return undefined;}
				current.actions.push({ kind: "tool", name: toolMatch[1], chunks: parts });
				continue;
			}
			const waitMatch = /^wait\s+(\d+)$/.exec(line);
			if (waitMatch) {
				const milliseconds = Number(waitMatch[1]);
				if (!delay(milliseconds)) {return undefined;}
				current.actions.push({ kind: "wait", milliseconds });
				continue;
			}
			const usageMatch = /^usage\s+(.+)$/s.exec(line);
			if (usageMatch) {
				if (current.usage) {return undefined;}
				current.usage = usage(JSON.parse(usageMatch[1]));
				if (!current.usage) {return undefined;}
				continue;
			}
			const stopMatch = /^stop\s+(stop|length|toolUse)$/.exec(line);
			if (stopMatch) {
				if (current.stop) {return undefined;}
				current.stop = stopMatch[1] as SuccessReason;
				continue;
			}
			const failureMatch = /^(error|abort)\s+(.+)$/s.exec(line);
			if (failureMatch) {
				const message: unknown = JSON.parse(failureMatch[2]);
				if (typeof message !== "string" || current.stop) {return undefined;}
				current.failure = { reason: failureMatch[1] === "error" ? "error" : "aborted", message };
				continue;
			}
			return undefined;
		}
	} catch {
		return undefined;
	}
	if (current.directives === 0 && responses.length === 0) {return undefined;}
	responses.push(finish(current));
	return responses;
}

function userText(message: Extract<Message, { role: "user" }>): string {
	return typeof message.content === "string"
		? message.content
		: message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
}

export function responseFor(messages: Message[]): Response {
	let userIndex = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index]?.role === "user") {userIndex = index; break;}
	}
	const message = messages[userIndex];
	const input = message?.role === "user" ? userText(message) : "";
	const scenario = parseScenario(input);
	if (!scenario) {
		return { actions: [{ kind: "text", chunks: [input] }], usage: emptyUsage(), reason: "stop" };
	}
	let step = 0;
	let pending: Set<string> | undefined;
	for (const item of messages.slice(userIndex + 1)) {
		if (item.role === "assistant") {
			const calls = item.stopReason === "error" || item.stopReason === "aborted"
				? []
				: item.content.filter((block) => block.type === "toolCall");
			pending = calls.length > 0 ? new Set(calls.map((call) => call.id)) : undefined;
		} else if (item.role === "toolResult" && pending?.delete(item.toolCallId) && pending.size === 0) {
			step++;
			pending = undefined;
		}
	}
	return scenario[step] ?? finish(emptyDraft());
}
