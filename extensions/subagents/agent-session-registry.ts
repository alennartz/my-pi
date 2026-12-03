import { childAgentPath } from './agent-path.js';
import type { AgentPath } from './agent-path.js';
import { createManagedChildSession } from './managed-child-session.js';
import type { ChildSessionConfig, ChildSessionHooks, ChildSessionRuntimeReplaced, ManagedChildSession, ManagedChildSessionDependencies } from './managed-child-session.js';
import type { MessagePort } from "./message-router.js";
import { createSessionTreeStore } from "./scoped-store.js";
import type { SessionTreeStore } from "../../lib/session-tree-store.js";
import { randomUUID } from "node:crypto";
import type { SubagentSettlementState } from "@pimote/sdk/subagents";
import { asRecord, stringField } from "./narrow.js";
import { required } from "../../lib/required.ts";
import type { SubagentTreeServices } from "./tree-services.js";

export type NodeOwnership = "external" | "registry";
export type AgentCostBreakdown = Readonly<{
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}>;
export type AgentUsage = Readonly<{
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	costBreakdown?: AgentCostBreakdown;
	turns: number;
}>;

/** Read the per-category costs when the source recorded them. */
export function costBreakdownFromUsage(usage: unknown): AgentCostBreakdown | undefined {
	if (!usage || typeof usage !== "object") {return undefined;}
	const cost = (usage as { cost?: unknown }).cost;
	if (!cost || typeof cost !== "object") {return undefined;}
	const raw = cost as Record<string, unknown>;
	const hasBreakdown = ["input", "output", "cacheRead", "cacheWrite"]
		.some((field) => typeof raw[field] === "number");
	if (!hasBreakdown) {return undefined;}
	return {
		input: typeof raw.input === "number" ? raw.input : 0,
		output: typeof raw.output === "number" ? raw.output : 0,
		cacheRead: typeof raw.cacheRead === "number" ? raw.cacheRead : 0,
		cacheWrite: typeof raw.cacheWrite === "number" ? raw.cacheWrite : 0,
	};
}

/** Add category costs while retaining the distinction between absent and zero. */
export function addCostBreakdown(
	first: AgentCostBreakdown | undefined,
	second: AgentCostBreakdown | undefined,
): AgentCostBreakdown | undefined {
	if (first === undefined && second === undefined) {return undefined;}
	return {
		input: (first?.input ?? 0) + (second?.input ?? 0),
		output: (first?.output ?? 0) + (second?.output ?? 0),
		cacheRead: (first?.cacheRead ?? 0) + (second?.cacheRead ?? 0),
		cacheWrite: (first?.cacheWrite ?? 0) + (second?.cacheWrite ?? 0),
	};
}

/** Subtract category costs while retaining the distinction between absent and zero. */
export function subtractCostBreakdown(
	current: AgentCostBreakdown | undefined,
	baseline: AgentCostBreakdown | undefined,
): AgentCostBreakdown | undefined {
	if (current === undefined && baseline === undefined) {return undefined;}
	return {
		input: (current?.input ?? 0) - (baseline?.input ?? 0),
		output: (current?.output ?? 0) - (baseline?.output ?? 0),
		cacheRead: (current?.cacheRead ?? 0) - (baseline?.cacheRead ?? 0),
		cacheWrite: (current?.cacheWrite ?? 0) - (baseline?.cacheWrite ?? 0),
	};
}

export type AgentOperationalSnapshot = Readonly<{
	state: "running" | "idle" | "waiting" | "errored" | "dead";
	/** Own usage only. Subtree deltas sum this field across the live nodes. */
	usage: AgentUsage;
	model?: string;
	/** Pi thinking level used for the current model. */
	thinkingLevel?: string;
	lastActivity?: string;
	lastOutput?: string;
	lastError?: string;
	lastTurnInput: number;
	contextWindow?: number;
	hasSubgroup: boolean;
	pendingCorrelations: readonly string[];
	/** Local ids retained for existing status and activity projections. */
	waitingFor: readonly string[];
	/** Root-relative targets captured when each pending correlation began. */
	waitingForPaths?: readonly AgentPath[];
	/** The user holds this child's settled results back from its parent. */
	held?: boolean;
	/** Set while the hold keeps a settled result from the parent. */
	heldSettlement?: SubagentSettlementState;
}>;
export type AgentNodeSnapshot = Readonly<{
	path: AgentPath;
	parentPath: AgentPath | null;
	localId: string | null;
	ownership: NodeOwnership;
	/** Stable at one public path until removal or path reuse. */
	incarnation: string;
	sessionId: string;
	sessionFile?: string;
	cwd: string;
	task?: string;
	/** Requested or persisted definition name, retained for compatibility. */
	agentDef?: string;
	/** Winning active persona presentation metadata. */
	persona?: string;
	personaIcon?: string;
	channels: readonly string[];
	operational: AgentOperationalSnapshot;
}>;
export type RegistryEvent =
	| { type: "node_added"; node: AgentNodeSnapshot }
	| { type: "node_updated"; previous: AgentNodeSnapshot; node: AgentNodeSnapshot }
	| { type: "node_removed"; node: AgentNodeSnapshot }
	| { type: "session_usage_changed"; node: AgentNodeSnapshot }
	| {
			type: "runtime_replaced";
			previous: AgentNodeSnapshot;
			node: AgentNodeSnapshot;
			oldSessionId: string;
			newSessionId: string;
	  };
export type ExternalRootNode = { readonly snapshot: AgentNodeSnapshot & { ownership: "external" } };
export type RegisteredAgentNode = {
	readonly snapshot: AgentNodeSnapshot & { ownership: "registry" };
	readonly session: ManagedChildSession;
};
export type AgentRegistryNode = ExternalRootNode | RegisteredAgentNode;

export function isRegisteredAgentNode(node: AgentRegistryNode): node is RegisteredAgentNode {
	return node.snapshot.ownership === "registry";
}
export type CreateAgentNodeRequest = {
	localId: string;
	task: string;
	agentDef?: string;
	/** Winning persona metadata, separate from the requested definition key. */
	persona?: string;
	personaIcon?: string;
	channels: string[];
	/**
	 * Child construction inputs, including the spawn-declared `persona` payload.
	 * The registry forwards this object into `ChildSessionConfig` as-is — the
	 * payload lives only there, never in a second registry-side store.
	 */
	session: Omit<ChildSessionConfig, "path" | "scope"> & { uplink: MessagePort };
	hooks: ChildSessionHooks;
	initialOperational: AgentOperationalSnapshot;
};
export type AgentSessionRegistryOptions = {
	root: AgentNodeSnapshot & { path: []; ownership: "external" };
	dependencies: ManagedChildSessionDependencies;
	/** Root-scoped services propagated into every child scope. */
	services: SubagentTreeServices;
	store?: SessionTreeStore;
	createSession?: typeof createManagedChildSession;
};

type InternalNode = {
	snapshot: AgentNodeSnapshot;
	session: ManagedChildSession;
	disposing?: Promise<void>;
};

type Reservation = {
	path: AgentPath;
	promise: Promise<void>;
	resolve: () => void;
};

function key(path: AgentPath): string { return JSON.stringify(path); }
function samePath(a: AgentPath, b: AgentPath): boolean { return a.length === b.length && a.every((part, i) => part === b[i]); }
function isPrefix(prefix: AgentPath, path: AgentPath): boolean { return prefix.length <= path.length && prefix.every((part, i) => part === path[i]); }
function cloneFreeze<T>(value: T): T {
	if (Array.isArray(value)) {return Object.freeze(value.map((item) => cloneFreeze(item))) as T;}
	if (value && typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [name, child] of Object.entries(value as Record<string, unknown>)) {result[name] = cloneFreeze(child);}
		return Object.freeze(result) as T;
	}
	return value;
}
function snapshotEqual(a: AgentNodeSnapshot, b: AgentNodeSnapshot): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Owns the live root-relative session tree and immutable operational snapshots.
 *
 * Nodes remain visible while their sessions are disposing, but their paths are
 * marked as removing so no new child can commit beneath a subtree that is
 * already owned by a teardown operation.
 */
export class AgentSessionRegistry {
	private readonly dependencies: ManagedChildSessionDependencies;
	private readonly createSession: typeof createManagedChildSession;
	private readonly scopedStore: SessionTreeStore;
	private readonly root: ExternalRootNode;
	private rootSnapshot: AgentNodeSnapshot & { ownership: "external"; path: [] };
	private readonly nodes = new Map<string, InternalNode>();
	private readonly usageBaselines = new Map<string, AgentUsage>();
	private readonly stagedSnapshots = new Map<string, AgentNodeSnapshot>();
	private readonly reservations = new Map<string, Reservation>();
	private readonly liveWaiters = new Map<string, Set<(isLive: boolean) => void>>();
	private readonly removing = new Set<string>();
	private readonly listeners = new Set<(event: RegistryEvent) => void>();
	private readonly removals = new Map<string, Promise<void>>();
	private readonly subtreeWaiters = new Set<{ path: AgentPath; resolve: () => void }>();
	/** Session files a pending batch resumes. Two runtimes never share one file. */
	private readonly resumingFiles = new Set<string>();
	private readonly services: SubagentTreeServices;
	private disposed = false;
	private disposal?: Promise<void>;

	constructor(options: AgentSessionRegistryOptions) {
		if (options.root.path.length !== 0 || options.root.ownership !== "external") {throw new Error("Registry root must be external path []");}
		this.rootSnapshot = cloneFreeze({
			...options.root,
			path: [],
			parentPath: null,
			ownership: "external",
			incarnation: options.root.incarnation ?? "root",
		}) as AgentNodeSnapshot & { ownership: "external"; path: [] };
		const registry = this;
		this.root = { get snapshot() { return registry.rootSnapshot; } };
		this.dependencies = options.dependencies;
		this.createSession = options.createSession ?? createManagedChildSession;
		this.scopedStore = options.store ?? createSessionTreeStore();
		this.services = options.services;
	}

	getScopedStore(): SessionTreeStore {
		return this.scopedStore;
	}

	get(path: AgentPath): AgentRegistryNode | undefined {
		if (path.length === 0) {return this.root;}
		const node = this.nodes.get(key(path));
		if (!node) {return undefined;}
		return this.publicNode(node);
	}

	getSnapshot(path: AgentPath): AgentNodeSnapshot | undefined {
		return this.get(path)?.snapshot;
	}

	/** Usage captured when a live node entered this registry. */
	getUsageBaseline(path: AgentPath): AgentUsage | undefined {
		const baseline = this.usageBaselines.get(key(path));
		if (!baseline) {return undefined;}
		return {
			...baseline,
			...(baseline.costBreakdown ? { costBreakdown: { ...baseline.costBreakdown } } : undefined),
		};
	}

	listChildren(parent: AgentPath): AgentNodeSnapshot[] {
		const result: AgentNodeSnapshot[] = [];
		for (const node of this.nodes.values()) {
			if (node.snapshot.parentPath && samePath(node.snapshot.parentPath, parent)) {result.push(node.snapshot);}
		}
		return result;
	}

	/**
	 * Wait for a currently constructing descendant to become live. Child-session
	 * startup uses this before replaying its own persisted children: the parent
	 * session is constructed before its registry node is committed.
	 *
	 * Returns false when `path` is neither live nor reserved, or when its
	 * construction fails. The registry owns that distinction so callers never
	 * need to observe its mutable construction state.
	 */
	waitForLiveNode(path: AgentPath): Promise<boolean> {
		const pathKey = key(path);
		if (this.nodes.has(pathKey)) {return Promise.resolve(true);}
		if (!this.reservations.has(pathKey)) {return Promise.resolve(false);}
		return new Promise((resolve) => {
			const waiters = this.liveWaiters.get(pathKey);
			if (waiters) {waiters.add(resolve);}
			else {this.liveWaiters.set(pathKey, new Set([resolve]));}
		});
	}

	/**
	 * Every live node below `parent`, depth-first: each node is immediately
	 * followed by its own descendants, and siblings keep registry insertion
	 * order. Presentation surfaces render this as one flat list whose tree shape
	 * is inferable from the paths; orchestration stays on `listChildren`.
	 */
	listDescendants(parent: AgentPath): AgentNodeSnapshot[] {
		const byParent = new Map<string, AgentNodeSnapshot[]>();
		for (const node of this.nodes.values()) {
			const parentPath = node.snapshot.parentPath;
			if (!parentPath) {continue;}
			const bucket = byParent.get(key(parentPath));
			if (bucket) {bucket.push(node.snapshot);}
			else {byParent.set(key(parentPath), [node.snapshot]);}
		}
		const result: AgentNodeSnapshot[] = [];
		const visit = (path: AgentPath): void => {
			for (const child of byParent.get(key(path)) ?? []) {
				result.push(child);
				visit(child.path);
			}
		};
		visit(parent);
		return result;
	}

	async createChildren(parent: AgentPath, requests: CreateAgentNodeRequest[]): Promise<RegisteredAgentNode[]> {
		this.assertCanCreate(parent);
		const localIds = new Set<string>();
		const paths: AgentPath[] = [];
		for (const request of requests) {
			if (request.localId === "parent") {throw new Error("Reserved parent agent ID");}
			if (localIds.has(request.localId)) {throw new Error(`Duplicate sibling id ${request.localId}`);}
			localIds.add(request.localId);
			const path = childAgentPath(parent, request.localId);
			const pathKey = key(path);
			if (this.nodes.has(pathKey) || this.reservations.has(pathKey) || this.isPathRemoving(path)) {
				throw new Error(`Duplicate or reserved sibling path ${request.localId}`);
			}
			paths.push(path);
		}
		const resumeFiles = requests.flatMap((request) => request.session.target.kind === "resume" ? [request.session.target.sessionFile] : []);
		for (const sessionFile of resumeFiles) {
			const holder = this.holderOf(sessionFile);
			if (holder) {throw new Error(`Session file is held by live agent ${holder.join("/")}; tear that agent down first.`);}
			if (this.resumingFiles.has(sessionFile) || resumeFiles.indexOf(sessionFile) !== resumeFiles.lastIndexOf(sessionFile)) {
				throw new Error("Session file is already being resumed.");
			}
		}

		// Reserve every path and resumed file synchronously before the first
		// await. A removal that starts after this point waits for these
		// reservations, and the commit check below rejects a batch that races
		// with subtree teardown.
		for (const sessionFile of resumeFiles) {this.resumingFiles.add(sessionFile);}
		for (const path of paths) {this.reserve(path);}
		const staged = new Map<string, InternalNode>();
		const created: InternalNode[] = [];
		try {
			for (let index = 0; index < requests.length; index++) {
				const request = requests[index];
				const path = paths[index];
				const pathKey = key(path);
				const structuralSnapshot = cloneFreeze({
					path: [...path],
					parentPath: [...parent],
					localId: request.localId,
					ownership: "registry" as const,
					incarnation: randomUUID(),
					sessionId: "",
					cwd: request.session.target.kind === "resume" ? "" : request.session.target.cwd,
					task: request.task,
					agentDef: request.agentDef,
					persona: request.persona,
					personaIcon: request.personaIcon,
					channels: [...request.channels],
					operational: request.initialOperational,
				}) as AgentNodeSnapshot;
				this.stagedSnapshots.set(pathKey, structuralSnapshot);
				const decoratedHooks: ChildSessionHooks = {
					onEvent: request.hooks.onEvent.bind(request.hooks),
					onUsage: request.hooks.onUsage?.bind(request.hooks),
					onSessionUsageChanged: (source) => {
						const node = this.nodes.get(pathKey);
						if (node?.session.session.sessionManager === source) {
							this.emit({ type: "session_usage_changed", node: node.snapshot });
						}
					},
					onDiagnostic: request.hooks.onDiagnostic?.bind(request.hooks),
					getCapabilities: request.hooks.getCapabilities?.bind(request.hooks),
					onShutdownRequested: request.hooks.onShutdownRequested.bind(request.hooks),
					onRuntimeReplaced: (replacement) => {
						this.applyRuntimeReplacement(pathKey, request, replacement);
					},
					onSessionChanged: (metadata) => {
						const previous = this.nodes.get(pathKey)?.snapshot ?? this.stagedSnapshots.get(pathKey);
						if (!previous) {
							request.hooks.onSessionChanged(metadata);
							return;
						}
						const next = cloneFreeze({
							...previous,
							sessionId: metadata.sessionId,
							sessionFile: metadata.sessionFile,
							cwd: metadata.cwd,
						}) as AgentNodeSnapshot;
						const liveNode = this.nodes.get(pathKey);
						if (liveNode) {
							if (!snapshotEqual(previous, next)) {
								liveNode.snapshot = next;
								this.emit({ type: "node_updated", previous, node: next });
							}
						} else {
							this.stagedSnapshots.set(pathKey, next);
						}
						request.hooks.onSessionChanged(metadata);
					},
				};
				const config: ChildSessionConfig = {
					...request.session,
					path,
					scope: {
						kind: "child",
						registry: this,
						path,
						identity: { id: request.localId, task: request.task, channels: [...request.channels] },
						uplink: request.session.uplink,
						services: this.services,
					},
				};
				const managed = await this.createSession(config, this.dependencies, decoratedHooks);
				const managedRecord = asRecord(managed) ?? {};
				const sessionObject = asRecord(managedRecord.session) ?? {};
				const current = required(this.nodes.get(pathKey)?.snapshot ?? this.stagedSnapshots.get(pathKey), "staged snapshot");
				const sessionId = stringField(managedRecord, "sessionId") ?? current.sessionId;
				const sessionFile = stringField(managedRecord, "sessionFile");
				const manager = asRecord(sessionObject.sessionManager);
				const getCwd = manager?.getCwd;
				const cwdFromManager = typeof getCwd === "function" ? String(getCwd.call(manager)) : "";
				const cwd = cwdFromManager || current.cwd || (request.session.target.kind === "resume" ? "" : request.session.target.cwd);
				const finalSnapshot = cloneFreeze({
					...current,
					sessionId,
					...(sessionFile !== undefined ? { sessionFile } : undefined),
					cwd,
				}) as AgentNodeSnapshot;
				this.stagedSnapshots.set(pathKey, finalSnapshot);
				const node: InternalNode = { snapshot: finalSnapshot, session: managed };
				staged.set(pathKey, node);
				created.push(node);
			}

			// Commit every node before releasing reservations or notifying observers.
			// Subscribers therefore see an all-or-nothing batch and cannot race a
			// later request into a path that has only partially become visible.
			if (this.disposed || this.isPathRemoving(parent) || paths.some((path) => this.isPathRemoving(path))) {
				throw new Error("Cannot commit child sessions beneath a removed registry subtree");
			}
			for (let index = 0; index < paths.length; index++) {
				const path = paths[index];
				const pathKey = key(path);
				this.nodes.set(pathKey, required(staged.get(pathKey), "staged node"));
				this.usageBaselines.set(pathKey, { ...requests[index].initialOperational.usage });
			}
			for (const path of paths) {
				const pathKey = key(path);
				this.stagedSnapshots.delete(pathKey);
				this.releaseReservation(pathKey, true);
			}
			for (const path of paths) {
				const node = required(this.nodes.get(key(path)), "committed node");
				this.emit({ type: "node_added", node: node.snapshot });
			}
			return created.map((node) => this.publicNode(node));
		} catch (error) {
			for (const node of created) {await this.disposeNode(node);}
			for (const path of paths) {
				this.stagedSnapshots.delete(key(path));
				this.releaseReservation(key(path));
			}
			throw error;
		} finally {
			for (const sessionFile of resumeFiles) {this.resumingFiles.delete(sessionFile);}
		}
	}

	updateOperational(path: AgentPath, next: AgentOperationalSnapshot): void {
		if (path.length === 0) {
			const snapshot = cloneFreeze({ ...this.rootSnapshot, operational: next }) as AgentNodeSnapshot & { ownership: "external"; path: [] };
			if (snapshotEqual(this.rootSnapshot, snapshot)) {return;}
			const previous = this.rootSnapshot;
			this.rootSnapshot = snapshot;
			this.emit({ type: "node_updated", previous, node: snapshot });
			return;
		}

		const pathKey = key(path);
		const node = this.nodes.get(pathKey);
		const current = node?.snapshot ?? this.stagedSnapshots.get(pathKey);
		if (!current) {return;}
		const snapshot = cloneFreeze({ ...current, operational: next }) as AgentNodeSnapshot;
		if (snapshotEqual(current, snapshot)) {return;}
		if (node) {
			const previous = node.snapshot;
			node.snapshot = snapshot;
			this.emit({ type: "node_updated", previous, node: snapshot });
		} else {
			// Construction-time SDK events are staged immutably and become the
			// snapshot published by node_added once the batch commits.
			this.stagedSnapshots.set(pathKey, snapshot);
		}
	}

	remove(path: AgentPath): Promise<void> {
		if (path.length === 0) {return Promise.reject(new Error("Cannot remove external root"));}
		const pathKey = key(path);
		const exact = this.removals.get(pathKey);
		if (exact) {return exact;}
		if (!this.nodes.has(pathKey) && !this.reservations.has(pathKey)) {return Promise.resolve();}
		for (const removingKey of this.removals.keys()) {
			// An ancestor removal already owns this descendant's disposal. Wait for
			// this subtree only, not the whole ancestor: disposing the ancestor
			// shuts down the manager whose mutation queue may hold this request.
			if (isPrefix(JSON.parse(removingKey) as AgentPath, path)) {return this.subtreeGone(path);}
		}

		const operation = this.removeSubtree(path, pathKey);
		this.removals.set(pathKey, operation);
		return operation;
	}

	subscribe(listener: (event: RegistryEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	dispose(): Promise<void> {
		if (this.disposal) {return this.disposal;}
		this.disposed = true;
		this.disposal = (async () => {
			await this.waitForReservations([]);
			const topLevel = this.nodes.values()
				.filter((node) => node.snapshot.parentPath && node.snapshot.parentPath.length === 0)
				.map((node) => node.snapshot.path)
				.toArray();
			await Promise.all(topLevel.map((path) => this.remove(path)));
		})();
		return this.disposal;
	}

	/** The live child whose session file this is, if any. */
	holderOf(sessionFile: string): AgentPath | undefined {
		for (const node of this.nodes.values()) {
			if (node.snapshot.sessionFile === sessionFile) {return node.snapshot.path;}
		}
		return undefined;
	}

	private applyRuntimeReplacement(pathKey: string, request: CreateAgentNodeRequest, replacement: ChildSessionRuntimeReplaced): void {
		const current = this.nodes.get(pathKey)?.snapshot ?? this.stagedSnapshots.get(pathKey);
		if (!current) {
			request.hooks.onRuntimeReplaced?.(replacement);
			return;
		}
		// ManagedChildSession calls onSessionChanged first. The explicit old id
		// lets this event reconstruct the previous public snapshot without keeping
		// a stale mutable slot between independent metadata updates.
		const oldSessionId = typeof replacement?.oldSessionId === "string"
			? replacement.oldSessionId
			: current.sessionId;
		const previous = oldSessionId === current.sessionId
			? current
			: cloneFreeze({ ...current, sessionId: oldSessionId }) as AgentNodeSnapshot;
		const session = replacement?.session;
		const next = cloneFreeze({
			...current,
			sessionId: typeof replacement?.newSessionId === "string"
				? replacement.newSessionId
				: typeof session?.sessionId === "string" ? session.sessionId : current.sessionId,
			...(session?.sessionFile !== undefined ? { sessionFile: session.sessionFile } : undefined),
			...(typeof session?.sessionManager?.getCwd === "function"
				? { cwd: session.sessionManager.getCwd() }
				: undefined),
		}) as AgentNodeSnapshot;
		const liveNode = this.nodes.get(pathKey);
		if (liveNode) {
			liveNode.snapshot = next;
			this.emit({
				type: "runtime_replaced",
				previous,
				node: next,
				oldSessionId,
				newSessionId: typeof replacement?.newSessionId === "string" ? replacement.newSessionId : next.sessionId,
			});
		} else {
			this.stagedSnapshots.set(pathKey, next);
		}
		request.hooks.onRuntimeReplaced?.(replacement);
	}

	private assertCanCreate(parent: AgentPath): void {
		if (this.disposed || this.disposal) {throw new Error("Registry is disposed");}
		if (!this.get(parent)) {throw new Error(`Unknown parent path ${JSON.stringify(parent)}`);}
		if (this.isPathRemoving(parent)) {throw new Error(`Registry subtree ${JSON.stringify(parent)} is being removed`);}
	}

	private isPathRemoving(path: AgentPath): boolean {
		for (let length = 1; length <= path.length; length++) {
			if (this.removing.has(key(path.slice(0, length)))) {return true;}
		}
		return false;
	}

	private reserve(path: AgentPath): void {
		const pathKey = key(path);
		let resolve!: () => void;
		const promise = new Promise<void>((done) => { resolve = done; });
		this.reservations.set(pathKey, { path: [...path], promise, resolve });
	}

	private releaseReservation(pathKey: string, isLive = false): void {
		const reservation = this.reservations.get(pathKey);
		if (!reservation) {return;}
		this.reservations.delete(pathKey);
		reservation.resolve();
		this.releaseSubtreeWaiters();
		const waiters = this.liveWaiters.get(pathKey);
		if (!waiters) {return;}
		this.liveWaiters.delete(pathKey);
		for (const resolve of waiters) {resolve(isLive);}
	}

	private async waitForReservations(prefix: AgentPath): Promise<void> {
		const waits = this.reservations.values()
			.filter((reservation) => isPrefix(prefix, reservation.path))
			.map((reservation) => reservation.promise)
			.toArray();
		if (waits.length > 0) {await Promise.all(waits);}
	}

	private async removeSubtree(path: AgentPath, pathKey: string): Promise<void> {
		const marked = new Set<string>();
		this.removing.add(pathKey);
		marked.add(pathKey);
		try {
			// Wait for a construction that raced this removal to either commit (which
			// is rejected by the removing marker) or dispose and release its paths.
			await this.waitForReservations(path);
			const targets = [...this.nodes.entries()]
				.filter(([, node]) => isPrefix(path, node.snapshot.path))
				.sort((a, b) => b[1].snapshot.path.length - a[1].snapshot.path.length);
			for (const [nodeKey] of targets) {
				if (!this.removing.has(nodeKey)) {
					this.removing.add(nodeKey);
					marked.add(nodeKey);
				}
			}
			for (const [nodeKey, node] of targets) {
				if (this.nodes.get(nodeKey) !== node) {continue;}
				await this.disposeNode(node);
				if (this.nodes.get(nodeKey) !== node) {continue;}
				this.nodes.delete(nodeKey);
				this.usageBaselines.delete(nodeKey);
				this.stagedSnapshots.delete(nodeKey);
				this.emit({ type: "node_removed", node: node.snapshot });
				this.releaseSubtreeWaiters();
			}
		} finally {
			for (const nodeKey of marked) {this.removing.delete(nodeKey);}
			this.removals.delete(pathKey);
			this.releaseSubtreeWaiters();
		}
	}

	/** Resolves once no live or reserved path remains at or below `path`. */
	private subtreeGone(path: AgentPath): Promise<void> {
		if (!this.hasSubtree(path)) {return Promise.resolve();}
		return new Promise((resolve) => {
			this.subtreeWaiters.add({ path: [...path], resolve });
		});
	}

	private hasSubtree(path: AgentPath): boolean {
		for (const node of this.nodes.values()) {
			if (isPrefix(path, node.snapshot.path)) {return true;}
		}
		for (const reservation of this.reservations.values()) {
			if (isPrefix(path, reservation.path)) {return true;}
		}
		return false;
	}

	private releaseSubtreeWaiters(): void {
		for (const waiter of this.subtreeWaiters) {
			if (this.hasSubtree(waiter.path)) {continue;}
			this.subtreeWaiters.delete(waiter);
			waiter.resolve();
		}
	}

	private disposeNode(node: InternalNode): Promise<void> {
		if (!node.disposing) {
			node.disposing = (async () => {
				try {
					await node.session.dispose();
				} catch (error) {
					console.error(`[subagents] Disposing ${JSON.stringify(node.snapshot.path)} failed:`, error);
				}
			})();
		}
		return node.disposing;
	}

	private publicNode(node: InternalNode): RegisteredAgentNode {
		return {
			get snapshot() { return node.snapshot as RegisteredAgentNode["snapshot"]; },
			session: node.session,
		};
	}

	private emit(event: RegistryEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (error) {
				console.error("[subagents] Registry listener failed:", error);
			}
		}
	}
}
