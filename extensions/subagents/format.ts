/**
 * Shared formatting helpers for the subagents extension.
 */
import { asRecord } from "./narrow.js";

/**
 * Format a token count compactly: raw below 1k, one-decimal "k" below 10k,
 * rounded "k" below 1M, one-decimal "M" above. Used by the widget, panel
 * cards, and group/teardown usage reports so all three render identically.
 */
export function formatTokenCount(count: number): string {
	if (count < 1000) {return count.toString();}
	if (count < 10_000) {return `${(count / 1000).toFixed(1)}k`;}
	if (count < 1_000_000) {return `${Math.round(count / 1000)}k`;}
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function activityLine(text: string): string {
	return text.replaceAll(/[\r\n\t ]+/g, " ").trim();
}

export function toolActivity(toolName: string, input: unknown): string {
	const args = asRecord(input) ?? {};
	const detail = args.command ? activityLine(String(args.command))
		: args.path ? String(args.path)
		: Object.keys(args).join(", ");
	return `${toolName}(${detail})`.replaceAll(/[\r\n]+/g, " ");
}
