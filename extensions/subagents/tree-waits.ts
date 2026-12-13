import type { AgentPath } from "./agent-path.js";
import type { AgentSessionRegistry } from "./agent-session-registry.js";

export type WaitBlocker = "refused" | "stalled";

export function waitExplanation(reason: WaitBlocker, directed: boolean): string {
	const problem = reason === "refused" ? "Cannot wait" : "Possible deadlock";
	const scope = directed ? "the requested agents' subtrees" : "your subtree";
	return `${problem}: no one in ${scope} is working. Read the downstream board and mention whoever can resume work, or finish your turn.`
		+ (directed ? " If another branch can help, use wait without agents." : "");
}

/** Only suspended tools participate. An idle owner gets normal notices, never a deadlock wake-up. */
export class TreeWaits {
	private readonly parked = new Map<string, () => void>();

	constructor(private readonly registry: AgentSessionRegistry) {}

	park(path: AgentPath, interrupt: (reason: WaitBlocker) => void, targets?: () => ReadonlySet<string>): () => void {
		const key = JSON.stringify(path);
		if (this.parked.has(key)) {throw new Error("A wait is already in progress.");}
		const hasWork = () => {
			const selected = targets?.();
			return this.registry.listDescendants(path).some(({ path: descendant, operational }) =>
				operational.state === "running" && (!selected || selected.has(descendant[path.length])),
			);
		};
		if ((path.length === 0 || targets) && !hasWork()) {
			interrupt("refused");
			return () => {};
		}

		const resume = () => {
			if (this.parked.get(key) !== wake) {return;}
			this.parked.delete(key);
			const current = this.registry.getSnapshot(path)?.operational;
			if (current?.state === "waiting") {this.registry.updateOperational(path, { ...current, state: "running" });}
		};
		const wake = () => {
			if (hasWork()) {return;}
			resume();
			interrupt("stalled");
		};
		this.parked.set(key, wake);
		const current = this.registry.getSnapshot(path)?.operational;
		if (current?.state === "running") {this.registry.updateOperational(path, { ...current, state: "waiting" });}

		// Never check the new waiter itself. If it chooses to wait again, that
		// transition gives its nearest waiting ancestor the next decision.
		for (let depth = path.length - 1; depth >= 0; depth--) {
			const ancestor = path.slice(0, depth);
			if (!this.parked.has(JSON.stringify(ancestor))) {continue;}
			this.interruptIfInactive(ancestor);
			break;
		}
		return resume;
	}

	interruptIfInactive(path: AgentPath): void {
		this.parked.get(JSON.stringify(path))?.();
	}
}
