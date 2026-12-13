# Manual Test Plan

Persistent, repo-wide manual test plan. Lists primary user journeys — the
high-value happy paths whose breakage would constitute an unacceptable
regression. Topic-specific edge cases live in `docs/manual-tests/<topic>.md`,
not here.

## What this repo produces

A pi package: TypeScript extensions, Markdown skills, agent definitions,
prompt templates. Users exercise it by running pi with the package
installed/loaded. The extensions are loaded at pi startup and surface tools,
TUI widgets, and lifecycle hooks. The most direct manual driver is therefore
**a live pi process with this package loaded** — invoking the surfaced tools
the way the model would. For this repo, the parent agent inside pi already
has the relevant tool surface (subagent/fork/teardown/resurrect/await/etc.)
and IS the test harness.

## Primary User Journeys

### J1: Subagent lifecycle — spawn, team board, teardown

**What:** Spawn two children. Check that both assignments appear in sequence
and that mentions inside task text wake nobody. Record a quiet post, then
mention one child. Both should be able to read both posts; only the mentioned
child gets a `<board_post>` notice. Have it mention `@parent` while the parent
is awaiting results. Handle the interruption, collect final results, then
tear down the children.

For a nested team, verify the middle agent must choose `local` or
`downstream` for reads and posts. While it waits with `wait({})`, mention
it on one board. The other board should show no trace of the post.

**Why:** Subagents are the foundation of every workflow phase that delegates
work (architecting, impl-planning, implementing, code-review, autoflow).
Breakage here breaks the entire pipeline.

**Driver:** [Direct tool driver](README.md#direct-tool-driver-no-separate-file).
`persona-workspaces/run.mjs --only D1` also checks selective mentions.

### J2: Subagent resurrect — bring a torn-down agent back

**What:** After teardown, pass the `session_id` from the report as `sessionId`
to `resurrect`. Check for a new assignment on the same team board. Verify
that the agent retains its conversation, re-resolves its persona policy, and
keeps its previous model unless a pin or explicit override wins. Check that an
unknown session ID fails without publishing an assignment.

**Why:** Recovery from premature teardown is the motivating feature of
DR-aligned subagent persistence. If resurrection silently widens tool
surface or loses conversation, the feature is worse than nothing — it's a
capability-escalation bug.

**Driver:** direct invocation of `subagent`/`teardown`/`resurrect` tools by
the parent pi agent.

### J3: Fork — clone parent into a child

**What:** Use the `fork` tool to clone the parent's session into a child
that inherits full conversation context and runs an independent task. Verify
its assignment appears on the team board and its final result reaches the
parent via `wait({ agents: "all" })` or an idle notice.

**Why:** Fork is the divergent-exploration primitive used by skills that
want a "fresh-eyes" review without losing the originating context.

**Driver:** direct invocation of `fork`, `board_read`, and `wait({ agents: "all" })`
from a parent with substantive conversation history.

### J4: Workflow pipeline phase

**What:** Run a single workflow skill (e.g. `manual-testing` itself) end-
to-end via the autoflow harness or by direct invocation, and verify the
expected artifacts land in `docs/`.

**Why:** The pipeline is the user-facing product of this repo. Each phase
must produce its artifact and hand off cleanly to the next.

**Driver:** TBD — exercised implicitly by every autoflow run; explicit
tooling would be a `pi exec` harness that can drive a phase non-
interactively. Fold in when a topic needs it.

### J5: Worktree lifecycle

**What:** `/worktree` create → resume → cleanup, with optional change
transfer.

**Why:** Worktree is the branch-isolation primitive used during multi-topic
development.

**Driver:** TBD — needs a scratch git repo and a way to drive `/worktree`
non-interactively.

### J6: Parent session resume restores subagents with faithful status

**What:** A parent pi process that had live subagents is killed and **resumed**
(`pi --session <file>`). On resume, the subagents extension restores each child
from its persisted session file. Verify restored agents show correct status:
`state: idle` (not stuck `running`), and usage/cost/turns/model/lastOutput
recomputed from the child's own session file, plus a correct `hasSubgroup` flag.

**Why:** This path runs on every real-world pi restart that had subagents alive.
Before the recompute change, restored agents were seeded `running`/zeroed and
reported stale status until they happened to run another turn — silent status
corruption in the widget, panel, and `check_status`. A regression here is
invisible until a user notices their dashboard lying.

**Driver:** `tools/manual-test/resume-restore/run.mjs` — drives a real
`pi --mode rpc` through spawn → idle → kill → resume and asserts the restored
`check_status` detail against an independent re-parse of the child session.

### J7: Model-tier selection — prompt injection and spawn resolution

**What:** The subagents extension advertises named model tiers (`cheap`,
`medium`, `smart`, `frontier`) via a `## Model Tiers` table injected into the
system prompt, resolves tier names (and raw model ids) to concrete models on
the spawn path from a global + project JSON config overlay, exposes a
`list_models` catalog tool, and emits a once-per-session notice when tiers are
unconfigured. Verify: the table is injected (and the old `## Available Models`
list is gone), config overlay resolves correctly (project overrides global,
unshadowed global keys survive; project tier config is read regardless of
project trust), a tier spawn runs the configured model while an unconfigured tier falls back to the session
default, raw ids still pass through, and `list_models` returns a priced
catalog table.

**Why:** Skills and agent definitions select models by tier, so tier
resolution silently governs the cost and capability of every delegated phase.
A broken table or misresolved tier ships wrong-cost/wrong-capability models
with no visible error — a silent, expensive regression.

**Driver:** `tools/manual-test/model-tiers/run.mjs` — drives a real
`pi --mode rpc` under a controlled `PI_CODING_AGENT_DIR`, capturing the
assembled provider payload via a probe extension and driving live tier/raw
spawns and `list_models`. (See `tools/manual-test/README.md`.)

### J8: Persona workspace takeover — the directory IS the specialist

**What:** Boot pi in a directory whose `AGENTS.md` has `kind: persona` front
matter. The persona body replaces the system-prompt preamble wholesale — a
silent takeover by design (`/sysprompt`'s projection is the pre-run
visibility surface) — and the front matter binds `model` (with `:<level>`
thinking suffix), `tools` (exact `resolveChildToolPolicy` normalization),
and `skills` (per-run list filter). Precedence and resilience paths: an
explicit `--system-prompt` outranks the directory; plain/unknown-`kind`
AGENTS.md files are left alone; mid-session edits apply next run; the
persona is authoritative at session boundaries — resume, reload, and fork
are one continuation case that re-applies the declaration's model/thinking/
tools over the user's mid-session choices. No takeover ever announces: the
only announcement is the child-side override notice (plus the `subagent`
tool-result note) when a spawn-declared persona loses wholesale to the
workspace persona (J9).

**Why:** This is the topic journey of persona workspaces — "cd into a
directory, launch pi, and the session IS the specialist from the first
message." Silent mis-takeover or a slapped-back model/tools choice would
either hijack a general session or defeat a specialist workspace.

**Driver:** `tools/manual-test/persona-workspaces/run.mjs` (checks R1–R6).

### J9: Spawned persona identity — body as preamble, workspace override

**What:** Spawn subagents via `persona:` — the definition body becomes the
child's preamble (never stacked under the generic persona), silently (the
takeover announces nothing). A named persona spawned into a persona
workspace loses wholesale to the workspace (body + capability fields + model
pin) with the child-side override notice naming both, plus an override note
in the `subagent` tool result (`persona 'X' overridden by workspace persona
'Y' (<cwd>)`) so the calling LLM's belief is corrected at spawn time. A
persona's `model` pin beats an explicit spawn `model` (gap-fill only);
children load project resources from their arbitrary cwd; forks of a
persona-workspace parent wear the workspace persona silently.

**Why:** The spawn path is how specialists are deployed across every
workflow phase; the old addendum-stacking caused identity confusion this
journey eliminates. A silent workspace/persona merge would leave the
orchestrator believing it deployed one identity when another is active.

**Driver:** `tools/manual-test/persona-workspaces/run.mjs` (checks D1–D2).
