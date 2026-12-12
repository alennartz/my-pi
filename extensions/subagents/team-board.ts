import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentPath } from "./agent-path.js";
import { getPersistencePaths } from "./persistence.js";

export type BoardPost = Readonly<{
	boardId: string;
	sequence: number;
	timestamp: number;
	author: string;
	message: string;
	mentions: readonly string[];
	kind: "post" | "assignment";
}>;

type Page = { before?: number; limit?: number };
type Listener = (post: BoardPost) => void;
type BoardEvent = { kind: "changed" } | { kind: "post"; post: BoardPost };

/** The only capability a child receives. It can't select its author or reach another team. */
export interface BoardPort {
	post(message: string): BoardPost;
	read(page: Page): { members: readonly string[]; latest: number; posts: readonly BoardPost[] };
	subscribe(listener: Listener): () => void;
}

export function assertMemberName(id: string): void {
	if (["parent", "user", "all"].includes(id)) {throw new Error(`"${id}" is a reserved agent id`);}
	if (!/^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u.test(id)) {
		throw new Error(`Invalid agent id "${id}". Use letters, numbers, underscores, hyphens or dots between segments.`);
	}
}

function resolveMentions(message: string, author: string, members: readonly string[]): string[] {
	const targets = new Set<string>();
	// Require a whole handle so an address or a path can't accidentally broadcast.
	for (const match of message.matchAll(/(?:^|\s)@([\p{L}\p{N}_/-]+(?:\.[\p{L}\p{N}_/-]+)*)(?=$|\s|[,:;!?)\]}]|\.($|\s))/gu)) {
		const id = match[1];
		if (id === "all") {
			for (const member of members) {targets.add(member);}
		} else if (members.includes(id)) {
			targets.add(id);
		} else {
			throw new Error(`Unknown board member @${id}. Members: ${members.join(", ")}. Escape a literal @ with a backslash.`);
		}
	}
	targets.delete(author);
	return [...targets];
}

/** One log beside the owning session's child lifecycle log, never in a fork's copied context. */
function loadHistory(file: string | undefined): BoardPost[] {
	if (!file || !existsSync(file)) {return [];}
	const posts: BoardPost[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) {continue;}
		const post: BoardPost = JSON.parse(line);
		if (post.sequence !== posts.length + 1 || !post.boardId || (posts.length && post.boardId !== posts[0].boardId)
			|| typeof post.message !== "string" || typeof post.author !== "string" || !Array.isArray(post.mentions)
			|| !Number.isFinite(post.timestamp) || (post.kind !== "assignment" && post.kind !== "post")) {
			throw new Error(`Invalid team board record ${posts.length + 1} in ${file}`);
		}
		posts.push(Object.freeze({ ...post, mentions: Object.freeze(post.mentions) }));
	}
	return posts;
}

/** One root's live provider feed. Membership changes and ordered appends are distinct events. */
export class BoardDirectory {
	private readonly teams = new Map<string, TeamBoard>();
	private readonly listeners = new Set<(event: BoardEvent) => void>();

	readonly feed = {
		list: () => Array.from(this.teams.values(), (team) => team.snapshot()),
		read: ({ boardId, ...page }: Page & { boardId: string }) => this.team(boardId).read(page),
		post: async ({ boardId, message }: { boardId: string; message: string }) => this.team(boardId).postAsUser(message),
		subscribe: (listener: (event: BoardEvent) => void) => {
			this.listeners.add(listener);
			return () => { this.listeners.delete(listener); };
		},
	};

	team(id: string): TeamBoard {
		const board = this.teams.get(id);
		if (!board) {throw new Error("This team board is no longer available.");}
		return board;
	}

	changed(team: TeamBoard): void {
		if (team.available) {this.teams.set(team.id, team);}
		else if (this.teams.get(team.id) === team) {this.teams.delete(team.id);}
		else {return;}
		this.publish({ kind: "changed" });
	}

	publish(event: BoardEvent): void {
		for (const listener of this.listeners) {
			try { listener(event); } catch (error) { console.error("[subagents] Board listener failed:", error); }
		}
	}
}

/** A seat is tied to a spawn, not to a reusable display name. */
class Seat {
	private listener?: Listener;
	private readonly pending: BoardPost[] = [];

	subscribe(listener: Listener): () => void {
		this.listener = listener;
		for (const post of this.pending.splice(0)) {listener(post);}
		return () => { if (this.listener === listener) {this.listener = undefined;} };
	}

	notify(post: BoardPost): void {
		if (this.listener) {this.listener(post);}
		else {this.pending.push(post);}
	}
}

export class TeamBoard {
	readonly id: string;
	readonly parent: BoardPort;
	private readonly seats = new Map<string, Seat>();
	private readonly staged = new Map<string, Seat>();
	private readonly posts: BoardPost[];
	private readonly file?: string;
	private closed = false;

	constructor(
		private readonly directory: BoardDirectory,
		private readonly parentPath: AgentPath,
		parentSessionFile: string | undefined,
		private readonly wake: (id: string) => void,
		private readonly serialize: (operation: () => Promise<BoardPost>) => Promise<BoardPost>,
	) {
		this.file = parentSessionFile && join(getPersistencePaths(parentSessionFile).rootDir, "board.jsonl");
		this.posts = loadHistory(this.file);
		this.id = this.posts[0]?.boardId ?? randomUUID();
		this.parent = this.reserve("parent");
		this.seats.set("parent", this.takeSeat("parent"));
		this.directory.changed(this);
	}

	get available(): boolean {
		return !this.closed && (this.seats.size > 1 || this.posts.length > 0);
	}

	snapshot() {
		return { boardId: this.id, parentPath: [...this.parentPath], members: [...this.seats.keys()], latest: this.posts.length };
	}

	/** Child extensions bind before the registry commits the entire spawn batch. */
	reserve(id: string): BoardPort {
		if (this.closed || this.staged.has(id) || this.seats.has(id)) {throw new Error(`Cannot join team as ${id}`);}
		const seat = new Seat();
		this.staged.set(id, seat);
		const check = () => {
			if (this.seats.get(id) !== seat) {throw new Error(`Inactive team member: ${id}`);}
		};
		return {
			post: (message) => { check(); return this.post(id, message); },
			read: (page) => {
				check();
				return { members: [...this.seats.keys()], latest: this.posts.length, posts: this.read(page) };
			},
			subscribe: (listener) => seat.subscribe(listener),
		};
	}

	private takeSeat(id: string): Seat {
		const seat = this.staged.get(id);
		if (!seat) {throw new Error(`No reserved seat for ${id}`);}
		this.staged.delete(id);
		return seat;
	}

	activate(children: readonly { id: string; task: string }[], restoring: boolean): void {
		for (const { id } of children) {
			if (this.staged.has(id)) {this.seats.set(id, this.takeSeat(id));}
		}
		this.directory.changed(this);
		// Seed a pre-board session once. The manager submits new tasks; a brief never wakes anyone.
		if (!restoring || this.posts.length === 0) {
			for (const { id, task } of children) {this.append("assignment", "parent", task, [id]);}
		}
	}

	leave(id: string): void {
		this.staged.delete(id);
		if (this.seats.delete(id)) {this.directory.changed(this);}
	}

	close(): void {
		this.closed = true;
		this.seats.clear();
		this.staged.clear();
		this.directory.changed(this);
	}

	read({ before, limit }: Page): readonly BoardPost[] {
		const end = Math.min(this.posts.length, Math.max(0, (before ?? this.posts.length + 1) - 1));
		return this.posts.slice(Math.max(0, end - Math.min(100, Math.max(1, limit ?? 30))), end);
	}

	postAsUser(message: string): Promise<BoardPost> {
		return this.serialize(async () => {
			if (this.directory.team(this.id) !== this) {throw new Error("The team board has changed.");}
			return this.post("user", message);
		});
	}

	private post(author: string, message: string): BoardPost {
		if (!this.available) {throw new Error("No team board. Spawn a child first.");}
		if (!message.trim() || message.length > 8000) {throw new Error("Post 1–8000 characters of non-blank text.");}
		const mentions = resolveMentions(message, author, [...this.seats.keys()]);
		const recipients = mentions.map((id) => ({ id, seat: this.seats.get(id) }));
		const post = this.append("post", author, message, mentions);
		for (const { id, seat } of recipients) {
			if (!seat || this.seats.get(id) !== seat) {continue;}
			if (id !== "parent") {this.wake(id);}
			seat.notify(post);
		}
		return post;
	}

	private append(kind: BoardPost["kind"], author: string, message: string, mentions: string[]): BoardPost {
		const post = Object.freeze({
			boardId: this.id, sequence: this.posts.length + 1, timestamp: Date.now(),
			kind, author, message, mentions: Object.freeze(mentions),
		});
		if (this.file) {
			mkdirSync(dirname(this.file), { recursive: true });
			appendFileSync(this.file, JSON.stringify(post) + "\n", { mode: 0o600 });
		}
		this.posts.push(post);
		this.directory.publish({ kind: "post", post });
		return post;
	}
}
