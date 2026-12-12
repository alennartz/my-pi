/**
 * Views over pi event fields that the SDK types as `any` or leaves
 * undeclared. Handlers narrow those fields here instead of trusting them.
 */
import type { ToolExecutionStartEvent } from "@earendil-works/pi-coding-agent";
import { asRecord, stringField } from "./narrow.js";

/** A tool-execution start read through declared and observed fields. */
export type ToolExecutionStartView = {
	toolCallId: string;
	toolName: string | undefined;
	args: unknown;
};

/** Read a tool-execution start; the runtime also reports the tool under `tool`. */
export function toolExecutionStartView(event: ToolExecutionStartEvent): ToolExecutionStartView {
	const raw = asRecord(event);
	return {
		toolCallId: event.toolCallId,
		toolName: event.toolName ?? stringField(raw?.tool, "name"),
		args: event.args ?? raw?.input,
	};
}
