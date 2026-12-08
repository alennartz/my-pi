import type { AgentPath } from "./agent-path.js";
import type { SubagentControlPort } from "./control-port.js";
import type { RunningToolProgress } from "./tool-progress.js";

export type ChildTurnSource = Readonly<{
	sessionId: string;
	messageEntryId: string;
	sessionFile?: string;
	childPath?: AgentPath;
}>;

export type ChildTurnListener = (source: ChildTurnSource) => Promise<void>;

/** Root-scoped services every manager in one tree shares. */
export type SubagentTreeServices = Readonly<{
	control: SubagentControlPort;
	toolProgress: RunningToolProgress;
	publishTurnEnd(source: ChildTurnSource): Promise<void>;
	/** Report a descendant restore. The provider turns ready once every reported restore ends. */
	trackRestore(restore: Promise<unknown>): void;
}>;
