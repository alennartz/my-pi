import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SubagentAgentStatus } from "@pimote/sdk/subagents";
import type { AgentPath } from "./agent-path.js";
import type { AgentSessionRegistry } from "./agent-session-registry.js";
import { isSettledState } from "./agent-set.js";
import type { AgentCompletionOutcome, SubagentManager } from "./agent-set.js";
import type { BoardPost } from "./team-board.js";
import { serializeAgentComplete, serializeAwaitStatus } from "./messages.js";
import { NotificationQueue } from "./notification-queue.js";
import type { BoardWake, Notice, NoticeDelivery } from "./notification-queue.js";
import { waitExplanation } from "./tree-waits.js";
import type { WaitBlocker } from "./tree-waits.js";
import { messageCardDetails } from "./presenters.js";
import type { SubagentCard } from "./presenters.js";
import { SettlementLedger } from "./settlements.js";
import type { ChildRef, ChildWait, HoldRecord, LiveChild, PendingSettlement, RemovalAnswers, Settlement } from "./settlements.js";
import { createStopSequenceManager } from "./stop-sequences.js";
import type { StopSequenceManager } from "./stop-sequences.js";
import { randomUUID } from "node:crypto";
import { settlementReceiptDetails, settlementReceipts } from "./settlement-receipts.js";
import { truncateForModel, truncateMiddle } from "../../lib/truncate.ts";

export type WaitReport = Readonly<{
	reason: BoardWake | "completed";
	text: string;
	statuses: readonly SubagentAgentStatus[];
	interrupted: boolean;
	error?: string;
	receipts?: readonly string[];
}>;

/**
 * Turn-level coordination for one manager: the settlement ledger, the parent
 * notification queue, waits, and stop markers.
 */
export class TurnCoordinator {
	private readonly queue: NotificationQueue;
	private readonly stopSequences: StopSequenceManager;
	private readonly notifiedTierIssues = new Set<string>();
	private readonly ledger: SettlementLedger;
	private resultWait?: ChildWait;
	private bound: { manager: SubagentManager; registry: AgentSessionRegistry; path: AgentPath } | undefined;
	/** Notices sent to pi whose message the parent's session has not committed yet, by delivery id. */
	private readonly inFlight = new Map<string, { notices: readonly Notice[]; mode: NoticeDelivery }>();
	private awaitingReceipt = false;
	private restoredReceipts?: ReadonlySet<string>;

	/**
	 * `parent.idle` reports whether pi can start a turn now, without queueing
	 * behind a run it is preparing. `parent.entries` reads the parent's
	 * session entries, where committed notices appear.
	 */
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly parent: Readonly<{ idle(): boolean; entries(): readonly SessionEntry[] }>,
	) {
		this.queue = new NotificationQueue((notices, mode) => this.deliver(notices, mode));
		this.stopSequences = typeof pi.on === "function"
			? createStopSequenceManager(pi)
			: { add() {}, remove() {}, addOnce() {}, clear() {} };
		this.ledger = new SettlementLedger({
			offer: (ref, settlement, replaced, ids, removed) => this.offerCompletion(ref, settlement, replaced, ids, removed),
			withdraw: (ref) => this.queue.take((notice) => notice.settles !== undefined && sameRef(notice.settles.ref, ref)).length > 0,
			persistHold: (ref, hold) => this.manager().persistHold(ref, hold),
			commitRemoved: (ids) => this.manager().commitRemovedSettlements(ids),
			publishHold: (ref, hold) => this.publishHold(ref, hold),
			live: (ref) => this.live(ref),
		});
	}

	bind(manager: SubagentManager, registry: AgentSessionRegistry, path: AgentPath): void {
		this.bound = { manager, registry, path };
	}

	// Child lifecycle, reported by the manager.

	childStarted(agentId: string): void {
		const ref = this.manager().getAgentRef(agentId);
		if (ref) {this.ledger.runStarted(ref);}
	}

	childSettled(agentId: string, outcome: AgentCompletionOutcome = {}): void {
		const manager = this.manager();
		const ref = manager.getAgentRef(agentId);
		const status = manager.getAgentStatus(agentId);
		if (!ref || !status) {return;}
		const state = outcome.aborted ? "stopped" : status.state === "errored" ? "errored" : status.state === "dead" ? "dead" : "idle";
		this.ledger.settled(ref, {
			state,
			...(state === "idle" && status.lastOutput !== undefined ? { output: status.lastOutput } : undefined),
			...(state === "errored" || state === "dead" ? { error: status.lastError || "Agent run ended with an error" } : undefined),
			...(manager.getSessionId(agentId) !== undefined ? { sessionId: manager.getSessionId(agentId) } : undefined),
			usage: status.usage,
		});
		this.checkRemainingWait(state);
	}

	pendingAnswers(ref: ChildRef): readonly Settlement[] {
		this.reconcile();
		return this.ledger.pendingAnswers(ref);
	}

	childRemoved(ref: ChildRef, source: "model" | "user", persist: (pending: readonly PendingSettlement[]) => void): RemovalAnswers {
		this.reconcile();
		const result = this.ledger.removed(ref, source, persist);
		if (source === "model" && result.receipts.length > 0) {this.awaitingReceipt = true;}
		return result;
	}

	removalRestored(ref: ChildRef, pending: readonly PendingSettlement[]): void {
		this.restoredReceipts ??= settlementReceipts(this.parent.entries()).settlements;
		this.ledger.restoreRemoved(ref, pending, this.restoredReceipts);
	}

	childRestored(ref: ChildRef, hold: HoldRecord): void {
		this.restoredReceipts ??= settlementReceipts(this.parent.entries()).settlements;
		this.ledger.restore(ref, hold, this.restoredReceipts);
	}

	setHold(ref: ChildRef, held: boolean): void {
		this.ledger.setHold(ref, held);
	}

	// Parent notices.

	queueDiagnostic(id: string, message: string): void {
		this.queue.queue({ kind: "message", content: `<agent_diagnostic from="${id}">\n${message}\n</agent_diagnostic>` });
		this.resultWait?.interrupt();
	}

	queuePost(board: "local" | "downstream", post: BoardPost): void {
		const body = post.message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
		const content = `<board_post board="${board}" from="${post.author}" sequence="${post.sequence}">\n${body}\n</board_post>`;
		this.queue.queue({ kind: "message", content, post: { ...post, board } });
		this.resultWait?.interrupt();
	}

	deliverRemoval(ref: ChildRef, content: string, card: SubagentCard, ids: readonly string[]): void {
		this.deliver([{ kind: "notice", content, card, ...(ids.length > 0 ? { settles: { ref, ids } } : undefined) }], "park");
		this.checkRemainingWait("removed");
	}

	// Parent run boundaries.

	prepareRun(triggerId: string | undefined): void {
		this.reconcile();
		// A previous trigger that failed preparation never emitted agent_settled.
		this.retryNotices((id, mode) => mode === "trigger" && id !== triggerId);
	}

	runStarted(): void {
		this.reconcile();
		this.queue.runStarted();
	}

	/** A turn boundary inside a parent run. True when notices joined the run. */
	boundary(): boolean {
		this.finishBatch();
		return this.queue.boundary();
	}

	runSettled(aborted: boolean): void {
		this.finishBatch();
		this.retryNotices(() => true);
		this.queue.runSettled(aborted);
	}

	private retryNotices(include: (id: string, delivery: NoticeDelivery) => boolean): void {
		const retry: Notice[] = [];
		for (const [id, { mode, notices }] of this.inFlight) {
			if (!include(id, mode)) {continue;}
			this.inFlight.delete(id);
			retry.push(...notices);
		}
		this.queue.requeue(retry);
	}

	/** Confirm receipts after pi commits the entries. `message_end` can precede the append. */
	private reconcile(): void {
		if (this.inFlight.size === 0 && !this.awaitingReceipt) {return;}
		const receipts = settlementReceipts(this.parent.entries());
		const retry: Notice[] = [];
		for (const [id, { notices }] of this.inFlight) {
			if (!receipts.notices.has(id)) {continue;}
			this.inFlight.delete(id);
			for (const notice of notices) {
				if (notice.settles?.ids.some((receipt) => !receipts.settlements.has(receipt))) {retry.push(notice);}
			}
		}
		this.ledger.delivered(receipts.settlements);
		this.queue.requeue(retry);
	}

	private finishBatch(): void {
		this.reconcile();
		this.ledger.releaseWaitClaims();
		this.awaitingReceipt = false;
	}

	// Waits.

	private park(wake: (reason: WaitBlocker) => void, wait?: ChildWait): () => void {
		if (!this.bound) {throw new Error("Turn coordinator is not bound to a manager");}
		const targets = wait && (() => new Set(wait.statuses()
			.filter(({ state }) => state === "waiting" || state === "running")
			.flatMap(({ path }) => path.slice(-1))));
		return this.bound.registry.waits.park(this.bound.path, wake, targets);
	}

	// Partial awaits can outlive the last working sibling. A user stop or
	// removal also bypasses the notice that normally ends an open root wait.
	private checkRemainingWait(state: Settlement["state"] | "removed"): void {
		if (!this.bound) {return;}
		const { registry, path } = this.bound;
		const blocked = this.resultWait
			? this.resultWait.statuses().some((status) => status.state === "waiting")
			: path.length === 0 && (state === "stopped" || state === "removed");
		if (blocked) {registry.waits.interruptIfInactive(path);}
	}

	async wait(
		ids: readonly string[] | undefined,
		signal: AbortSignal | undefined,
		onProgress: (statuses: readonly SubagentAgentStatus[]) => void,
	): Promise<WaitReport> {
		if (!ids) {
			const reason = await this.queue.waitForNotice((wake) => this.park(wake), signal);
			const error = reason === "notice" ? undefined : waitExplanation(reason, false);
			return { reason, text: error ?? "A notice follows this result.", statuses: [], interrupted: false, error };
		}
		const manager = this.manager();
		if (this.queue.hasMessages()) {
			return {
				reason: "notice",
				text: "A message reached you before this wait began. It follows this result; read it before you wait again.",
				statuses: this.currentStatuses(ids),
				interrupted: true,
			};
		}
		if (signal?.aborted) {throw new Error("Wait cancelled.");}
		const refs = ids.flatMap((id) => {
			const ref = manager.getAgentRef(id);
			return ref ? [ref] : [];
		});
		const wait = this.ledger.wait(refs);
		this.queue.setWaiting(true);
		const stopProgress = wait.onChange(() => onProgress(wait.statuses()));
		const initial = wait.statuses();
		onProgress(initial);
		const onAbort = (): void => wait.cancel();
		signal?.addEventListener("abort", onAbort, { once: true });
		this.resultWait = wait;
		try {
			// Already settled results and user-held answers don't depend on a running agent.
			const resume = initial.some(({ state }) => state === "running" || state === "waiting")
				? this.park((reason) => wait.interrupt(reason), wait)
				: undefined;
			const result = await wait.result.finally(resume);
			const lines = result.statuses.map((status) => serializeAwaitStatus({
				id: status.path.at(-1) ?? "",
				state: status.state,
				...(status.output !== undefined ? { output: status.output } : undefined),
				...(status.error !== undefined ? { error: status.error } : undefined),
				...(status.sessionId !== undefined ? { sessionId: status.sessionId } : undefined),
				...(status.replacedHeldResult ? { replaced: true } : undefined),
			}));
			const error = result.blocker && waitExplanation(result.blocker, true);
			if (result.interrupted) {lines.unshift(error ?? "Wait interrupted: a message reached you. It follows this result.");}
			this.awaitingReceipt ||= result.receipts.length > 0;
			const text = lines.join("\n");
			const bounded = await truncateForModel(text);
			if (signal?.aborted) {throw new Error("Wait cancelled.");}
			return {
				reason: result.blocker ?? (result.interrupted ? "notice" : "completed"),
				text: bounded.truncated && !bounded.fullOutputPath ? text : bounded.text,
				statuses: result.statuses,
				interrupted: result.interrupted,
				error,
				receipts: result.receipts,
			};
		} finally {
			this.resultWait = undefined;
			signal?.removeEventListener("abort", onAbort);
			stopProgress();
			this.queue.setWaiting(false);
		}
	}

	/** Live per-child status without a wait. */
	currentStatuses(ids: readonly string[]): SubagentAgentStatus[] {
		const manager = this.manager();
		return ids.flatMap((id) => {
			const ref = manager.getAgentRef(id);
			const live = ref ? this.live(ref) : undefined;
			if (!ref || !live) {return [];}
			const held = this.ledger.hold(ref).held && live.settlement !== undefined;
			return [{
				path: [...ref.path],
				state: held ? "held" : live.state,
				...(!held && live.settlement?.output !== undefined ? { output: live.settlement.output } : undefined),
				...(!held && live.settlement?.error !== undefined ? { error: live.settlement.error } : undefined),
				...(live.settlement?.sessionId !== undefined ? { sessionId: live.settlement.sessionId } : undefined),
			}];
		});
	}

	// Misc turn state.

	addStopSequenceOnce(sequence: string): void {
		this.stopSequences.addOnce(sequence);
	}

	notifyTierIssueOnce(
		ctx: { ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
		message: string,
	): void {
		if (this.notifiedTierIssues.has(message)) {return;}
		this.notifiedTierIssues.add(message);
		ctx.ui.notify(message, "warning");
	}

	private manager(): SubagentManager {
		if (!this.bound) {throw new Error("Turn coordinator is not bound to a manager");}
		return this.bound.manager;
	}

	private live(ref: ChildRef): LiveChild | undefined {
		const snapshot = this.bound?.registry.getSnapshot(ref.path);
		if (!snapshot || snapshot.ownership !== "registry" || snapshot.incarnation !== ref.incarnation) {return undefined;}
		const operational = snapshot.operational;
		if (!isSettledState(operational.state)) {return { state: operational.state };}
		const failed = operational.state === "errored" || operational.state === "dead";
		return {
			state: operational.state,
			settlement: {
				state: operational.state === "errored" ? "errored" : operational.state === "dead" ? "dead" : "idle",
				...(!failed && operational.lastOutput !== undefined ? { output: operational.lastOutput } : undefined),
				...(failed ? { error: operational.lastError || "Agent run ended with an error" } : undefined),
				sessionId: snapshot.sessionId,
				usage: operational.usage,
			},
		};
	}

	private publishHold(ref: ChildRef, hold: HoldRecord): void {
		const registry = this.bound?.registry;
		const snapshot = registry?.getSnapshot(ref.path);
		if (!registry || !snapshot || snapshot.incarnation !== ref.incarnation) {return;}
		const heldSettlement = hold.held ? hold.pending.at(-1)?.settlement.state : undefined;
		const { held: _held, heldSettlement: _settlement, ...operational } = snapshot.operational;
		registry.updateOperational(ref.path, {
			...operational,
			...(hold.held ? { held: true } : undefined),
			...(heldSettlement !== undefined ? { heldSettlement } : undefined),
		});
	}

	private offerCompletion(ref: ChildRef, settlement: Settlement, replaced: boolean, ids: readonly string[], removed: boolean): void {
		const manager = this.manager();
		const id = ref.path.at(-1) ?? "";
		const state = settlement.state === "stopped" ? "idle" : settlement.state;
		let content = serializeAgentComplete({
			id,
			status: state,
			output: settlement.output,
			error: settlement.error,
			sessionId: settlement.sessionId,
			...(replaced ? { replaced: true } : undefined),
		});
		if (removed) {content = `Agent "${id}" was removed. Its undelivered result follows.\n\n${content}`;}
		else if (manager.allDone() && !manager.getAgentStatuses().some((status) => {
			const child = manager.getAgentRef(status.id);
			return child !== undefined && this.ledger.hold(child).held;
		})) {
			const total = manager.getAgentStatuses().length;
			content += `\n\nAll ${total} agent${total === 1 ? "" : "s"} have settled. Mention agents by ID in board_post to ask questions or continue their work. When you're done with them, call teardown to clean up.`;
		}
		this.queue.queue({ kind: "completion", settles: { ref, ids }, content, card: completionCard(ref.path, settlement, replaced) });
	}

	private deliver(notices: readonly Notice[], requested: NoticeDelivery): void {
		// A turn can start only while pi is idle. Otherwise the notice joins the
		// run pi is starting or running, never its steering queue.
		const triggerPending = requested === "trigger" && this.inFlight.values().some(({ mode }) => mode === "trigger");
		const mode = requested === "trigger" && (triggerPending || !this.parent.idle()) ? "context" : requested;
		const deliveryId = randomUUID();
		this.inFlight.set(deliveryId, { notices, mode });
		const cards = notices.flatMap((notice) => notice.card ? [notice.card] : []);
		const boardPosts = notices.flatMap((notice, noticeIndex) => notice.post ? [{ ...notice.post, noticeIndex }] : []);
		const ids = notices.flatMap((notice) => notice.settles?.ids ?? []);
		const text = notices.map((notice) => notice.content).join("\n");
		const content = ids.length > 0 ? text : truncateMiddle(text).content;
		const message = {
			customType: "subagents",
			content,
			display: true,
			details: {
				...messageCardDetails(cards), subagentNoticeId: deliveryId, ...settlementReceiptDetails(content, ids),
				...(boardPosts.length > 0 ? { boardPosts, boardPostsOnly: boardPosts.length === notices.length, noticeCount: notices.length } : undefined),
			},
		};
		this.pi.sendMessage(message, mode === "trigger" ? { triggerTurn: true } : { triggerTurn: false });
		if (mode !== "trigger" && requested !== "context") {this.reconcile();}
	}

	clear(): void {
		try {
			this.reconcile();
		} catch (error) {
			console.error("[subagents] Reading final settlement receipts failed:", error);
		}
		this.ledger.clear();
		this.queue.clear();
		this.inFlight.clear();
		this.stopSequences.clear();
	}
}

/** The card of one child completion notice. */
export function completionCard(path: AgentPath, settlement: Settlement, replaced: boolean): SubagentCard {
	return {
		kind: "completion",
		state: settlement.state === "errored" || settlement.state === "dead" ? "error" : settlement.state === "stopped" ? "aborted" : "complete",
		data: {
			operation: "completion",
			parameters: {},
			result: {
				path: [...path],
				...settlement,
				...(replaced ? { replacedHeldResult: true } : undefined),
			},
		},
	};
}

function sameRef(left: ChildRef, right: ChildRef): boolean {
	return left.incarnation === right.incarnation && JSON.stringify(left.path) === JSON.stringify(right.path);
}
