import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerLooseTool } from "../../lib/tool-args.ts";
import { truncateForModel } from "../../lib/truncate.ts";
import type { BoardPort } from "./team-board.js";
import type { BoardWake } from "./notification-queue.js";
import { waitExplanation } from "./tree-waits.js";

const board = Type.String({
	enum: ["local", "downstream"],
	description: "Local includes you, your parent and siblings; downstream includes you and your children; required on two boards, otherwise defaults to your only board.",
});
const post = Type.Object({
	boardId: Type.String(), sequence: Type.Integer(), timestamp: Type.Number(),
	kind: Type.String({ enum: ["post", "assignment"] }), author: Type.String(),
	message: Type.String(), mentions: Type.Array(Type.String()),
});

type Teams = { local?: BoardPort; downstream?: BoardPort };

function select(teams: Teams, requested?: string) {
	if (!requested && teams.local && teams.downstream) {
		throw new Error('You belong to two boards. Specify board: "local" or "downstream".');
	}
	const name = requested ?? (teams.local ? "local" : "downstream");
	if (name !== "local" && name !== "downstream") {throw new Error("Unknown board. Choose local or downstream.");}
	const port = teams[name];
	if (!port) {throw new Error(`You have no ${name} board.`);}
	return { name, port };
}

async function result<T>(data: T) {
	const bounded = await truncateForModel(JSON.stringify(data));
	return { content: [{ type: "text" as const, text: bounded.text }], details: { boardResult: data }, structuredContent: data };
}

export function registerBoardTools(
	pi: ExtensionAPI,
	getTeams: (signal?: AbortSignal) => Promise<Teams>,
	wait: (signal?: AbortSignal) => Promise<BoardWake>,
): void {
	registerLooseTool(pi, {
		name: "board_read",
		label: "Read team board",
		exposure: "direct",
		annotations: { readOnlyHint: true },
		promptSnippet: "Discover teammates, assignments and earlier discussion without waking anyone.",
		description: "Returns board, members, latest sequence and the newest page of posts in chronological order. When truncated, pass nextBefore as before for older posts.",
		parameters: Type.Object({
			board: Type.Optional(board),
			before: Type.Optional(Type.Integer({ minimum: 1, description: "Exclusive post sequence; defaults to the end." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Number of posts, default 30." })),
		}),
		outputSchema: Type.Object({
			board, members: Type.Array(Type.String()), latest: Type.Integer(), posts: Type.Array(post),
			truncated: Type.Boolean(), nextBefore: Type.Optional(Type.Integer()),
		}),
		execute: async (_id, params, signal) => {
			const { name, port } = select(await getTeams(signal), params.board);
			const page = port.read({ before: params.before, limit: params.limit });
			const first = page.posts[0]?.sequence ?? 0;
			return result({ board: name, ...page, truncated: first > 1, ...(first > 1 && { nextBefore: first }) });
		},
	});
	registerLooseTool(pi, {
		name: "board_post",
		label: "Post to team board",
		exposure: "direct",
		executionMode: "sequential",
		promptSnippet: "Coordinate mid-task, ask questions or reawaken teammates with mentions.",
		promptGuidelines: [
			"Use board_post for coordination, not final results: your final text goes to your parent automatically.",
			"To escalate between teams, use board_post explicitly on the other board; posts are never forwarded.",
		],
		description: "Appends a public message and returns board and post without waiting for replies. Only mentions wake members: @name, @parent (the board owner), or @all (this team except you). Unknown mentions reject the entire post.",
		parameters: Type.Object({
			board: Type.Optional(board),
			message: Type.String({ minLength: 1, maxLength: 8000, description: "Put mentions at the start or after whitespace; escape literal @ with a backslash." }),
		}),
		outputSchema: Type.Object({ board, post }),
		execute: async (_id, params, signal) => {
			const { name, port } = select(await getTeams(signal), params.board);
			signal?.throwIfAborted();
			return result({ board: name, post: port.post(params.message) });
		},
	});
	pi.registerTool({
		name: "board_wait",
		label: "Wait for a mention",
		exposure: "model-only",
		executionMode: "sequential",
		promptSnippet: "Pause unfinished work until a teammate replies or mentions you.",
		promptGuidelines: ["When only a child's final result is needed, use await_agents instead of board_wait."],
		description: "Waits indefinitely for a mention on either board or a child notice, which follows the tool result. If the last active descendant starts waiting, you wake to check for a deadlock. The root cannot wait with no active descendants.",
		parameters: Type.Object({}),
		execute: async (_id, _params, signal) => {
			const teams = await getTeams(signal);
			if (!teams.local && !teams.downstream) {throw new Error("No team board to wait on.");}
			const reason = await wait(signal);
			const text = reason === "notice" ? "A notice follows this result." : waitExplanation(reason);
			return { content: [{ type: "text", text }], details: { reason }, isError: reason === "refused" };
		},
	});
}
