import type { AgentSessionServices, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BoardDirectory } from "./team-board.js";
import type { AgentPath } from "./agent-path.js";
import type { SubagentControlPort } from "./control-port.js";
import type { RunningToolProgress } from "./tool-progress.js";

export type ChildBashFactory = (services: AgentSessionServices, path: AgentPath, sections: Record<string, string>) => Promise<ToolDefinition | undefined>;
export type ChildExtensionFactory = (context: { cwd: string; path: AgentPath }) => readonly InlineExtension[];

export type ChildTurnStartSource = Readonly<{
	sessionId: string;
	cwd: string;
	sessionFile?: string;
	childPath?: AgentPath;
}>;

export type ChildTurnSource = Readonly<{
	sessionId: string;
	messageEntryId: string;
	turnEndEntryId?: string;
	cwd?: string;
	sessionFile?: string;
	childPath?: AgentPath;
}>;

export type ChildTurnStartListener = (source: ChildTurnStartSource) => Promise<void>;
export type ChildTurnListener = (source: ChildTurnSource) => Promise<void>;

/** Root-scoped services every manager in one tree shares. */
export type SubagentTreeServices = Readonly<{
	control: SubagentControlPort;
	boards: BoardDirectory;
	toolProgress: RunningToolProgress;
	createChildBash?: ChildBashFactory;
	createChildExtensions?: ChildExtensionFactory;
	publishTurnStart(source: ChildTurnStartSource): Promise<void>;
	publishTurnEnd(source: ChildTurnSource): Promise<void>;
	/** Report a descendant restore. The provider turns ready once every reported restore ends. */
	trackRestore(restore: Promise<unknown>): void;
}>;
