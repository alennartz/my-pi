import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_NAME_LENGTH = 200;

/** Match pi's session_info normalization: line breaks become spaces, trim. */
function normalizeName(raw: string): string {
	return raw.replaceAll(/[\r\n]+/g, " ").trim();
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.hasUI) {registerSessionName(pi);}
	});
}

function registerSessionName(pi: ExtensionAPI) {
	pi.registerTool({
		name: "set_session_name",
		label: "Set Session Name",
		exposure: "direct",
		description:
			"Set or clear the current session name with an optimistic concurrency check. Returns the effective name and the previous name. A mismatched oldName fails without revealing the current name.",
		promptSnippet: "Name the session once the task is clear",
		promptGuidelines: [
			'Call set_session_name with a short descriptive phrase (for example "fix webhook retry backoff"). Keep names 12 characters or fewer, prefixed with a two-letter code for the working directory.',
			"Once you have used set_session_name, use a much higher bar for changing it again: the session's goal must have drastically shifted.",
		],
		parameters: Type.Object({
			name: Type.String({
				description:
					"New session name. Line breaks become spaces and whitespace is trimmed. Pass an empty string to clear the name.",
			}),
			oldName: Type.String({
				description:
					"Name currently shown before this call. Pass an empty string when the session has no name.",
			}),
		}),
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		async execute(_toolCallId, params) {
			const name = normalizeName(params.name);
			if (name.length > MAX_NAME_LENGTH) {
				throw new Error(`Session name must be at most ${MAX_NAME_LENGTH} characters, got ${name.length}.`);
			}

			const previous = pi.getSessionName();
			if (params.oldName !== (previous ?? "")) {
				// A mismatch almost always means the user renamed the session. Push
				// back without naming it, so user preference prevails.
				throw new Error(
					"The session name changed since you last saw it. The user may have renamed it manually, so leave the name as is and do not retry.",
				);
			}

			if (name === (previous ?? "")) {
				const text = previous
					? `Session name unchanged: ${JSON.stringify(previous)}`
					: "Session has no name and no name was given; nothing to do.";
				return {
					content: [{ type: "text" as const, text }],
					details: { name: previous ?? null, previous: previous ?? null },
				};
			}

			pi.setSessionName(name);
			// pi normalizes again and an empty name clears the title; report the
			// effective value rather than the raw argument.
			const effective = pi.getSessionName();
			const text = effective
				? `Session name set: ${JSON.stringify(effective)}`
				: `Session name cleared${previous ? ` (was ${JSON.stringify(previous)})` : ""}.`;
			return {
				content: [{ type: "text" as const, text }],
				details: { name: effective ?? null, previous: previous ?? null },
			};
		},
	});
}
