import type { AgentOperationalSnapshot } from "./agent-session-registry.js";

/**
 * Pimote idle-reap responder: does this tree hold live background work?
 *
 * Pimote's reaper closes sessions that sit idle past its timeout with no
 * connected client. The root session cannot see in-process subagents, so the
 * subagents extension answers pimote's synchronous activity poll from the
 * registry snapshot (DR-054). Pimote learns only the boolean.
 *
 * Board waits can end on a mention, a child result or a timeout. Reaping would cancel them.
 *
 * The failure direction is asymmetric — a false "active" parks the session
 * (recoverable by explicit close) while a false "idle" destroys work — so
 * ambiguity resolves toward live.
 */

/** Minimal structural view of a registry node for the activity predicate. */
export interface ActivityNode {
	readonly path: readonly unknown[];
	readonly operational: {
		readonly state: AgentOperationalSnapshot["state"];
	};
}

/** True when closing the tree these nodes describe would destroy live work. */
export function hasLiveBackgroundWork(nodes: readonly ActivityNode[]): boolean {
	return nodes.some(({ operational }) => operational.state === "running" || operational.state === "waiting");
}
