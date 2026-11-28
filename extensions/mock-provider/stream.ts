import { randomUUID } from "node:crypto";
import {
	createAssistantMessageEventStream,
	ToolCallArgumentsStream,
} from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Message,
	Model,
	StreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import { emptyUsage, responseFor } from "./scenario.js";

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {throw new Error("Request was aborted");}
}

async function abortable<T>(value: T | PromiseLike<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) {return value;}
	return new Promise<T>((resolve, reject) => {
		const aborted = () => {
			signal.removeEventListener("abort", aborted);
			reject(new Error("Request was aborted"));
		};
		signal.addEventListener("abort", aborted, { once: true });
		Promise.resolve(value).then(
			(result) => {signal.removeEventListener("abort", aborted); resolve(result);},
			(error: unknown) => {signal.removeEventListener("abort", aborted); reject(error);},
		);
		if (signal.aborted) {aborted();}
	});
}

async function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	await new Promise<void>((resolve, reject) => {
		const aborted = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", aborted);
			reject(new Error("Request was aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", aborted);
			resolve();
		}, milliseconds);
		signal?.addEventListener("abort", aborted, { once: true });
		if (signal?.aborted) {aborted();}
	});
}

function messagesFromPayload(payload: unknown): Message[] {
	if (!payload || typeof payload !== "object" || !("messages" in payload) || !Array.isArray(payload.messages)) {
		throw new Error("Mock request payload must contain messages");
	}
	return payload.messages as Message[];
}

export function streamMock(model: Model<Api>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	const signal = options?.signal;

	async function emit(event: AssistantMessageEvent): Promise<void> {
		throwIfAborted(signal);
		stream.push(event);
		await new Promise<void>((resolve) => {setImmediate(resolve);});
		throwIfAborted(signal);
	}

	async function generate(): Promise<void> {
		try {
			throwIfAborted(signal);
			const originalPayload = { messages: structuredClone(context.messages) };
			const replacement = options?.onPayload
				? await abortable(options.onPayload(originalPayload, model), signal)
				: undefined;
			throwIfAborted(signal);
			const response = responseFor(messagesFromPayload(replacement === undefined ? originalPayload : replacement));
			output.usage = response.usage;
			await emit({ type: "start", partial: output });

			for (const action of response.actions) {
				throwIfAborted(signal);
				if (action.kind === "wait") {
					await wait(action.milliseconds, signal);
					continue;
				}
				const contentIndex = output.content.length;
				if (action.kind === "tool") {
					const block = { type: "toolCall" as const, id: randomUUID(), name: action.name, arguments: {} };
					const argumentsStream = new ToolCallArgumentsStream();
					output.content.push(block);
					await emit({ type: "toolcall_start", contentIndex, partial: output });
					for (const chunk of action.chunks) {
						throwIfAborted(signal);
						if (typeof chunk === "number") {await wait(chunk, signal); continue;}
						block.arguments = argumentsStream.append(chunk);
						await emit({ type: "toolcall_delta", contentIndex, delta: chunk, partial: output });
					}
					throwIfAborted(signal);
					Object.assign(block, argumentsStream.finish());
					await emit({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
					continue;
				}
				if (action.kind === "text") {
					const block = { type: "text" as const, text: "" };
					output.content.push(block);
					await emit({ type: "text_start", contentIndex, partial: output });
					for (const chunk of action.chunks) {
						throwIfAborted(signal);
						if (typeof chunk === "number") {await wait(chunk, signal); continue;}
						block.text += chunk;
						await emit({ type: "text_delta", contentIndex, delta: chunk, partial: output });
					}
					throwIfAborted(signal);
					await emit({ type: "text_end", contentIndex, content: block.text, partial: output });
					continue;
				}
				const block = { type: "thinking" as const, thinking: "" };
				output.content.push(block);
				await emit({ type: "thinking_start", contentIndex, partial: output });
				for (const chunk of action.chunks) {
					throwIfAborted(signal);
					if (typeof chunk === "number") {await wait(chunk, signal); continue;}
					block.thinking += chunk;
					await emit({ type: "thinking_delta", contentIndex, delta: chunk, partial: output });
				}
				throwIfAborted(signal);
				await emit({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
			}
			throwIfAborted(signal);
			output.stopReason = response.reason;
			if (response.reason === "error" || response.reason === "aborted") {
				output.errorMessage = response.errorMessage;
				stream.push({ type: "error", reason: response.reason, error: output });
			} else {
				stream.push({ type: "done", reason: response.reason, message: output });
			}
		} catch (error) {
			const reason = signal?.aborted ? "aborted" : "error";
			output.stopReason = reason;
			output.errorMessage = signal?.aborted ? "Request was aborted" : error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason, error: output });
		} finally {
			stream.end();
		}
	}

	queueMicrotask(() => {void generate();});
	return stream;
}
