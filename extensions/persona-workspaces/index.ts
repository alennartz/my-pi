/**
 * Persona Workspaces Extension
 *
 * Makes a persona workspace (an AGENTS.md with `kind: persona` front matter in
 * the session's cwd) initialize the session as that specialist, and makes
 * specialist definitions replace pi's default identity — the persona IS the
 * personality, not an addendum.
 *
 * Two handlers:
 * - `before_agent_start` — prompt binding, skills filter, the override notice.
 *   The persona body displaces pi's default identity through
 *   `systemPromptOptions.sections.preamble`; pi's own tool declarations,
 *   rules, docs, project context, and skills all stay, in pi's default
 *   order. The workspace's own AGENTS.md is filtered from `contextFiles` so
 *   pi cannot append it twice; ancestor AGENTS.md files and
 *   `AGENTS.<model>.md` overlays are untouched. A declared `skills` list
 *   filters the per-run skills view, while root sessions keep unlisted
 *   skills' slash commands loaded — extensions can add skills at discovery
 *   but not subtract. An explicit launch `--system-prompt` outranks the
 *   ambient persona and touches nothing.
 * - `session_start` — front-matter binding (model/tools) at every session
 *   start: the persona is persistent session config and authoritative at
 *   every session boundary, so fresh starts and continuations (`resume` and
 *   `reload` — the same thing — plus `fork`) alike re-apply the declaration
 *   over any mid-session choices. Mid-session run boundaries never rebind.
 *
 * Persona resolution comes from `declaration.ts`; spawn-declared payloads come
 * from Subagents' child-session registry (`../subagents/child-session-marker.ts`)
 * via `ctx.sessionManager`.
 *
 * The preamble override needs a patched host: unpatched pi throws on a
 * section named `preamble`. `host-patch.ts` self-heals the host at extension
 * activation (once per process per runtime directory; restart to activate).
 * Until it activates — first session after a pi/pimote update, or an
 * incompatible runtime — the persona stacks as a plain `<persona>` custom
 * section on top of pi's preamble instead.
 *
 * One active persona per session, all or nothing: a workspace declaration wins
 * wholesale over a spawn-declared payload, and the losing definition's fields
 * never bind. Subagent children get their capability fields at construction
 * (Subagents owns that path), so this extension never re-binds model/tools in
 * a child — prompt binding and notices are its whole child-side surface.
 *
 * Prompt composition: every prompt contribution in this package goes through
 * the structured prompt options (`sections`) — Subagents contributes a
 * `subagents` section and Model Prompt Overlays a `model-overlays` section —
 * so extension load order carries no correctness weight.
 */

import * as path from "node:path";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
	SessionHeader,
	SessionManager,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";

/** The session-manager surface the persona projection reads. */
type SessionManagerSurface = Pick<SessionManager, "getCwd"> & {
	getHeader?: () => SessionHeader | null;
	getBranch?: () => readonly SessionEntry[];
	getEntries?: () => readonly SessionEntry[];
};
import { Box, Text } from "@earendil-works/pi-tui";
import { loadWorkspacePersona } from "./declaration.ts";
import type { PersonaDeclaration } from "./declaration.ts";
import { ensurePreamblePatch } from "./host-patch.ts";
import type { PreamblePatchStatus } from "./host-patch.ts";
import { getSubagentPersona, isSubagentChildSession } from "../subagents/child-session-marker.ts";
import type { PersonaPayload } from "../subagents/child-session-marker.ts";
import { resolveChildToolPolicy } from "../subagents/child-tool-policy.ts";
import {
	TIERS_UNCONFIGURED_MESSAGE,
	loadTierConfig,
	resolveDeclaredModelRef,
	stripThinkingSuffix,
} from "../subagents/model-tiers.ts";

/** Custom message type for takeover notices; rendered for clean TUI display. */
export const PERSONA_NOTICE_TYPE = "persona-notice";

/**
 * How the persona body reaches the prompt. `override` (patched host): the
 * body is the preamble itself. `stacked` (unpatched or incompatible host):
 * the body rides as a plain custom section on top of pi's preamble until the
 * self-healing patch activates at the next session start.
 */
export type PreambleMode = "override" | "stacked";

/** The custom section name the stacked fallback binds the persona body under. */
export const STACKED_PERSONA_SECTION = "persona";

/**
 * The `session_start` reasons that re-open an existing conversation and can
 * never announce (the transcript carries the takeover notice). Binding does
 * not use this gate: front matter is persona-authoritative at every session
 * start.
 */
const CONTINUATION_REASONS: ReadonlySet<string> = new Set(["resume", "reload"]);

type SessionReason = SessionStartEvent["reason"];

/**
 * A notice's condition. "boot" survives only to classify legacy transcript
 * entries — every notice this extension emits now is an "override" (a persona
 * takeover of a fresh session is silent by design).
 */
type NoticeCondition = "boot" | "override";

/**
 * Metadata persisted with the notice (`details` survives into transcript
 * entries but is never sent to the LLM) so once-per-condition suppression can
 * be reconstructed from the transcript instead of a separate notice registry.
 */
type PersonaNoticeDetails = {
	condition: NoticeCondition;
	persona: string;
	sourcePath?: string;
	replaced?: string;
};

type PersonaNotice = {
	condition: NoticeCondition;
	content: string;
	details: PersonaNoticeDetails;
};

/** What one run must do: bind the persona body and optionally announce the takeover. */
type RunPlan = {
	body: string;
	dropContextPath?: string;
	declaredSkillNames?: string[];
	notice?: PersonaNotice;
};

/** The binding tier decided at activation, plus whether the user was told. */
type HostPatch = {
	mode: PreambleMode;
	status: PreamblePatchStatus;
	warned: boolean;
};

/** Activation result per host runtime directory; one patch attempt per dir. */
const hostPatches = new Map<string, HostPatch>();

/**
 * Ensure the host runtime carries the preamble override, once per directory.
 * Extension runtimes can be constructed repeatedly per process (child
 * sessions), so the attempt is memoized; the resulting tier is stable for the
 * process lifetime — the in-memory module only changes across sessions.
 */
function hostPatchFor(piPackageDir: string): HostPatch {
	const existing = hostPatches.get(piPackageDir);
	if (existing) {return existing;}
	const status = ensurePreamblePatch(piPackageDir);
	const hostPatch: HostPatch = {
		mode: status.kind === "already-patched" ? "override" : "stacked",
		status,
		warned: false,
	};
	hostPatches.set(piPackageDir, hostPatch);
	return hostPatch;
}

/** The tier the current host will bind with. Exported for /sysprompt's projection. */
export function personaBindingMode(): PreambleMode {
	return hostPatchFor(getPackageDir()).mode;
}

/**
 * Tell the user about the host patch exactly once: a restart hint when the
 * patch just landed, a warning when the host is incompatible or unwritable.
 * Both need a `ctx`, so this runs inside the first persona-bound request.
 */
function warnOnceAboutHostPatch(hostPatch: HostPatch, ctx: ExtensionContext): void {
	if (hostPatch.warned) {return;}
	if (hostPatch.status.kind === "patched") {
		hostPatch.warned = true;
		ctx.ui.notify("Patched pi preamble override; restart pi to activate it in this session.", "info");
		return;
	}
	if (hostPatch.status.kind === "incompatible" || hostPatch.status.kind === "failed") {
		hostPatch.warned = true;
		ctx.ui.notify(
			`Persona preamble override unavailable (${hostPatch.status.reason}); ` +
				`stacking the persona as a section until pi is patched.`,
			"warning",
		);
	}
}

/**
 * The only lifecycle state this extension keeps: the latest `session_start`
 * reason and whether it continued an existing conversation, keyed by the
 * SessionManager it was recorded for. Never persisted and never holding
 * declarations or notice flags — it just tells the prompt handler whether
 * this run may announce.
 */
type SessionStartState = {
	manager: object | undefined;
	reason: SessionReason | undefined;
	continuation: boolean;
};

export default function personaWorkspaces(pi: ExtensionAPI) {
	pi.registerMessageRenderer(PERSONA_NOTICE_TYPE, (message, { outputPad }, theme) => {
		const override = (message.details as PersonaNoticeDetails | undefined)?.condition === "override";
		const label = override ? "[persona override]" : "[persona]";
		const prefix = theme.fg(override ? "warning" : "success", label);
		const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${prefix} ${noticeText(message)}`, 0, 0));
		return box;
	});

	const sessionStart: SessionStartState = { manager: undefined, reason: undefined, continuation: false };

	pi.on("session_start", (event, ctx) => {
		recordSessionStart(
			sessionStart,
			ctx.sessionManager,
			event.reason,
			isContinuation(event.reason, ctx.sessionManager),
		);
		// Persona-authoritative at session boundaries: every session start —
		// fresh or continued — re-applies the declaration's front matter, so a
		// user's mid-session `/model` choice stands only until the session is
		// next opened (a continuation's fresh runtime would otherwise reset the
		// tool whitelist to pi's defaults).
		// A subagent child's model/tools/skills are construction-set by the
		// spawn path; binding here would slap that state back.
		if (getSubagentPersona(ctx.sessionManager) || isSubagentChildSession(ctx.sessionManager)) {return;}
		const workspace = loadWorkspacePersona(ctx.cwd);
		if (!workspace) {return;}
		return bindDeclaredFrontMatter(pi, ctx, workspace);
	});

	// Include tools registered by other session_start handlers in the persona loadout.
	pi.on("resources_discover", (_event, ctx) => {
		if (getSubagentPersona(ctx.sessionManager) || isSubagentChildSession(ctx.sessionManager)) {return;}
		const tools = loadWorkspacePersona(ctx.cwd)?.tools;
		if (tools) {bindDeclaredTools(pi, tools);}
	});

	pi.on("before_agent_start", (event, ctx) => {
		const plan = planRunBinding({
			workspace: loadWorkspacePersona(ctx.cwd),
			spawned: getSubagentPersona(ctx.sessionManager),
			explicitCustomPrompt: event.systemPromptOptions.customPrompt,
			continuation: recordedContinuation(sessionStart, ctx.sessionManager),
			transcript: transcriptEntries(ctx.sessionManager),
		});
		if (!plan) {return undefined;}
		const hostPatch = hostPatchFor(getPackageDir());
		warnOnceAboutHostPatch(hostPatch, ctx);
		applyRunPlan(event.systemPromptOptions, plan, hostPatch.mode);
		if (!plan.notice) {return undefined;}
		return { message: noticeMessage(plan.notice) };
	});
}

/**
 * Decide what one run must do. Pure: every input is an argument, nothing is
 * cached between runs. Returns undefined when the run stays untouched — no
 * persona at all, or an explicit `--system-prompt` that outranks the ambient
 * persona (nothing binds and nothing announces).
 */
export function planRunBinding(input: {
	workspace: PersonaDeclaration | undefined;
	spawned: PersonaPayload | undefined;
	explicitCustomPrompt: string | undefined;
	continuation: boolean;
	transcript: readonly unknown[];
}): RunPlan | undefined {
	// One active persona per session, all or nothing: the workspace declaration
	// wins wholesale over the spawn-declared payload; fields never merge.
	const persona = input.workspace ?? input.spawned;
	if (!persona) {return undefined;}
	if (input.explicitCustomPrompt) {return undefined;}
	return {
		body: persona.body,
		dropContextPath: input.workspace?.sourcePath,
		declaredSkillNames: input.workspace?.skills,
		notice: planNotice(input),
	};
}

/**
 * Compose the notice for this run, or undefined when the run must stay
 * silent. Only an override — a workspace declaration beating a spawn-declared
 * persona — ever announces: persona takeovers are silent by design (the
 * directory IS the agent; `/sysprompt`'s projection is the pre-run visibility
 * surface), and the calling orchestrator learns of an override from the
 * spawn tool result. Continuations (`resume`, `reload`, CLI resumes, `fork`)
 * never announce, and each condition announces at most once per session
 * instance — the transcript dedup decides.
 */
function planNotice(input: {
	workspace: PersonaDeclaration | undefined;
	spawned: PersonaPayload | undefined;
	continuation: boolean;
	transcript: readonly unknown[];
}): PersonaNotice | undefined {
	if (input.continuation) {return undefined;}
	const notice = composeNotice(input.workspace, input.spawned);
	if (!notice || noticeAlreadyAnnounced(input.transcript, notice.condition)) {return undefined;}
	return notice;
}

/**
 * The notice for a workspace declaration overriding a spawn-declared persona,
 * naming both. This is the only notice the extension emits: every other
 * persona binding is silent.
 */
function composeNotice(
	workspace: PersonaDeclaration | undefined,
	spawned: PersonaPayload | undefined,
): PersonaNotice | undefined {
	if (workspace && spawned) {
		return {
			condition: "override",
			content:
				`Persona override: workspace persona "${workspace.name}" (${workspace.sourcePath}) ` +
				`replaces the spawned persona "${spawned.name}" as this session's persona.`,
			details: {
				condition: "override",
				persona: workspace.name,
				sourcePath: workspace.sourcePath,
				replaced: spawned.name,
			},
		};
	}
	return undefined;
}

/** Apply the planned binding to this run's prompt options. */
function applyRunPlan(
	options: BeforeAgentStartEvent["systemPromptOptions"],
	plan: RunPlan,
	mode: PreambleMode,
): void {
	// Patched pi renders `sections.preamble` as the head identity section —
	// the persona IS the personality, at pi's first slot, with pi's own
	// tools/rules/docs untouched below it. An unpatched runtime cannot accept
	// that key, so the persona stacks as a plain custom section on top of the
	// preamble until the self-healing patch activates (next session start).
	options.sections[mode === "override" ? "preamble" : STACKED_PERSONA_SECTION] = plan.body;
	if (plan.dropContextPath !== undefined) {
		// Only the workspace's own declaration file, so pi cannot append it twice.
		options.contextFiles = options.contextFiles.filter((file) => file.path !== plan.dropContextPath);
	}
	if (plan.declaredSkillNames !== undefined) {
		const declared = new Set(plan.declaredSkillNames);
		options.skills = options.skills.filter((skill) => declared.has(skill.name));
	}
}

/** The transcript-visible custom message carrying the takeover notice. */
function noticeMessage(notice: PersonaNotice): BeforeAgentStartEventResult["message"] {
	return {
		customType: PERSONA_NOTICE_TYPE,
		content: notice.content,
		display: true,
		details: notice.details,
	};
}

/**
 * Whether a `session_start` continues an existing conversation instead of
 * starting a fresh one. `resume` and `reload` always do — the same thing from
 * the user's point of view. A `startup` is ambiguous: pi reports it both for
 * a brand-new session file and for a CLI-opened existing one (`pi --session
 * <existing>` boots as `startup` over a lived-in transcript; `resume` is only
 * dispatched for in-process switches) — a lived-in `startup` is a
 * continuation, while a CLI fork (header `parentSession`) starts a fresh
 * lineage and lets the inherited transcript decide. Continuations re-apply
 * the persona in full but never announce; a `fork` announces only when the
 * persona is new to its lineage (see `planNotice`).
 */
function isContinuation(reason: SessionReason, manager: SessionManagerSurface): boolean {
	if (CONTINUATION_REASONS.has(reason)) {return true;}
	if (reason !== "startup") {return false;} // `new`/`fork`: the transcript decides
	const header = sessionHeader(manager);
	if (header?.parentSession !== undefined) {return false;}
	return hasConversation(transcriptEntries(manager));
}

/** Whether a transcript carries prior user/assistant turns (a lived-in session). */
function hasConversation(entries: readonly unknown[]): boolean {
	return entries.some((entry) => {
		const record = entry as { type?: string; message?: { role?: string } } | null;
		return (
			record?.type === "message" &&
			(record.message?.role === "user" || record.message?.role === "assistant")
		);
	});
}

/** The session header a manager exposes (real pi sessions), or undefined. */
function sessionHeader(manager: SessionManagerSurface): { parentSession?: unknown } | undefined {
	const header = typeof manager.getHeader === "function" ? manager.getHeader() : undefined;
	return (header as { parentSession?: unknown } | null | undefined) ?? undefined;
}

/** Record the latest session-start state for the active session manager. */
function recordSessionStart(
	state: SessionStartState,
	manager: SessionManagerSurface,
	reason: SessionReason,
	continuation: boolean,
): void {
	state.manager = manager;
	state.reason = reason;
	state.continuation = continuation;
}

/**
 * Whether the session instance recorded for this manager continues an
 * existing conversation, defaulting to "no" when nothing was recorded (real
 * pi always dispatches `session_start` before the first run, so an unrecorded
 * reason means a fresh session instance, not a continuation).
 */
function recordedContinuation(state: SessionStartState, manager: SessionManagerSurface): boolean {
	return state.manager === manager ? state.continuation : false;
}

/**
 * Whether a persona notice for this condition is already on the transcript.
 * Legacy notice entries without details suppress every condition — what they
 * announced cannot be known, so nothing is re-announced.
 */
function noticeAlreadyAnnounced(
	transcript: readonly unknown[],
	condition: NoticeCondition,
): boolean {
	for (const entry of transcript) {
		const seen = personaNoticeCondition(entry);
		if (seen === undefined) {continue;}
		if (seen === "unknown" || seen === condition) {return true;}
	}
	return false;
}

/**
 * The notice condition a transcript entry records, "unknown" for a persona
 * notice whose condition cannot be derived, and undefined for any other entry.
 */
function personaNoticeCondition(entry: unknown): NoticeCondition | "unknown" | undefined {
	const record = entry as {
		type?: string;
		customType?: string;
		content?: unknown;
		details?: { condition?: unknown };
	} | null;
	if (!record || record.type !== "custom_message" || record.customType !== PERSONA_NOTICE_TYPE) {
		return undefined;
	}
	const condition = record.details?.condition;
	if (condition === "boot" || condition === "override") {return condition;}
	// Plain-message fallback: the content wording identifies the condition.
	const text = typeof record.content === "string" ? record.content : "";
	if (text.startsWith("Persona override")) {return "override";}
	if (text.startsWith("Persona takeover")) {return "boot";}
	return "unknown";
}

/**
 * The transcript surface for notice deduplication: the current branch when the
 * session manager exposes one (real pi sessions), else all entries.
 */
function transcriptEntries(sessionManager: SessionManagerSurface): readonly unknown[] {
	const entries = typeof sessionManager.getBranch === "function"
		? sessionManager.getBranch()
		: typeof sessionManager.getEntries === "function" ? sessionManager.getEntries() : undefined;
	return Array.isArray(entries) ? entries : [];
}

/**
 * Bind the workspace declaration's `model`/`tools` at session bind time —
 * every session start, fresh or continued (persona-authoritative at session
 * boundaries). Absent fields bind nothing and pi's baseline stands.
 */
async function bindDeclaredFrontMatter(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	declaration: PersonaDeclaration,
): Promise<void> {
	if (declaration.model) {await bindDeclaredModel(pi, ctx, declaration.model);}
	if (declaration.tools) {bindDeclaredTools(pi, declaration.tools);}
}

function bindDeclaredTools(pi: ExtensionAPI, tools: string[]): void {
	pi.setActiveTools(resolveChildToolPolicy({ kind: "persona", tools }).allowedTools ?? []);
}

/**
 * Bind a declared model reference (tier name or model id, `:<level>` suffix
 * allowed) through the shared model-reference resolver (`diagnostic` failure
 * policy). An unavailable or unauthenticated reference leaves the baseline in
 * place and reports with the existing tier diagnostics vocabulary; a model
 * that did not bind never has its thinking level applied.
 */
async function bindDeclaredModel(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	modelRef: string,
): Promise<void> {
	const tiers = loadTierConfig({
		globalPath: path.join(getAgentDir(), "model-tiers.json"),
		projectPath: path.join(ctx.cwd, ".pi", "model-tiers.json"),
	});
	const resolution = resolveDeclaredModelRef({
		ref: modelRef,
		tiers,
		available: ctx.modelRegistry.getAvailable(),
		failure: "diagnostic",
	});
	if (resolution.kind === "diagnostic") {
		ctx.ui.notify(resolution.diagnostic, "warning");
		return;
	}
	if (resolution.kind === "fallback") {
		// An unconfigured or unavailable tier leaves the baseline in place.
		const diagnostic =
			resolution.warning ??
			(resolution.tiersEmpty
				? TIERS_UNCONFIGURED_MESSAGE
				: `Model tier "${resolution.ref}" is not configured; using the session default model.`);
		ctx.ui.notify(diagnostic, "warning");
		return;
	}
	if (resolution.model === undefined) {return;}
	const bound = await pi.setModel(resolution.model);
	if (!bound) {
		// `setModel` returns false when the model's provider has no configured
		// authentication. The baseline model stands, and the persona's thinking
		// level must not be clamped onto it.
		ctx.ui.notify(
			`Model "${stripThinkingSuffix(resolution.canonical).model}" is not authenticated; using the session default model.`,
			"warning",
		);
		return;
	}
	if (resolution.thinking) {pi.setThinkingLevel(resolution.thinking);}
}

/** The informational text of a custom message (string content, or its text parts). */
function noticeText(message: { content: unknown }): string {
	if (typeof message.content === "string") {return message.content;}
	if (Array.isArray(message.content)) {
		return message.content
			.filter((part) => (part as { type?: string }).type === "text")
			.map((part) => (part as { text?: string }).text ?? "")
			.join("\n");
	}
	return "";
}
