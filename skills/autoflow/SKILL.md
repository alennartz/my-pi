---
name: autoflow
description: "Run the full development workflow pipeline — interactive brainstorm and architect, then autonomous phases via subagents."
disable-model-invocation: true
---

# Autoflow

## Invocation Contract (Strict)

- Unless otherwise specified start at the Brainstorm phase and proceed through this skill's workflow.

## Overview

Drive the full development workflow pipeline — brainstorm through cleanup — with minimal human intervention. The first two phases (brainstorm, architect) are interactive: you run them directly in conversation with the user. All subsequent phases run autonomously via subagents, with the primary agent orchestrating transitions, validating artifacts, and escalating only when necessary.

## Workspace Shape

Prove the workspace shape once, before brainstorm. List the child repositories at the top level:

```
find . -maxdepth 1 -mindepth 1 ! -name node_modules ! -name .git \
  ! -name dist ! -name build ! -name target ! -name .venv \
  -exec test -e {}/.git \; -print
```

Child repositories mean a multi-repo workspace. In Pimote, a primary hub and its task workspaces also qualify: look for `.pimote-hub.json` or `pimote:members (managed block)` inside `AGENTS.md`. A team (`kind: persona` at the root) can have the same markers; count only repository members, not personas. Prose alone is not proof.

**Single-repo workspace:** run every phase below as written. Add nothing to any task string and read no hub document.

**Multi-repo workspace:** resolve this skill's own directory and read its `HUB.md` before brainstorm. Keep its absolute path. Add this line to every phase task string:

```
Workspace: multi-repo. Read <absolute path to HUB.md> and follow its obligations for this phase. Pass its path to every subagent you spawn.
```

## Locating Sibling Phase Skills

Every phase skill this workflow drives (`brainstorming`, `architecting`, `test-writing`, `test-review`, `impl-planning`, `implementing`, `code-review`, `handle-review`, `manual-testing`, `cleanup`) is flagged `disable-model-invocation: true`. In order to invoke them resolve them as follows:

1. Take the absolute path this autoflow skill was loaded from — the `location` on this skill's own `<skill>` wrapper (or, if you read this file directly, the path you read it from).
2. That path's directory is this skill's own directory: `.../skills/autoflow`.
3. A sibling phase skill's file sits one level up, then into its own directory: `.../skills/<skill-name>/SKILL.md`.

Use this for every reference below. When you read a sibling skill yourself (Interactive Phases), just `read` the resolved absolute path. When you hand a phase to a subagent (Autonomous Phase Orchestration), resolve the absolute path yourself first and put that literal absolute path in the task string.

## Interactive Phases

### Brainstorm

1. Resolve the `brainstorming` skill's file per Locating Sibling Phase Skills, then read and follow it for the topic.
2. When the brainstorm is complete, commit the artifact (`docs/brainstorms/<topic>.md`).
3. Proceed to architect.

### Architect

1. Resolve the `architecting` skill's file per Locating Sibling Phase Skills, then read and follow it for the topic.
2. When the architecture is complete, commit the artifact (`docs/plans/<topic>.md`).
3. Before proceeding, evaluate skip decisions (see below).

## Skip Decisions

After architect completes, evaluate the scope of the change to decide which phases to run. The choice is *where to enter the pipeline* and *which optional phases to include* — the bullets below are the common cases, not the whole space of valid options.

- **Full pipeline** — for large or high-stakes changes: broad module impact, tricky behavioral contracts, security-sensitive surfaces. Proceed to test-write, then test-review etc.
- **Skip test-review** — Run test-write, then proceed directly to impl-plan. Test Review is mostly valuable for topics where a missed behavioral gap is expensive or where the intended behavior might be misunderstood by smaller models.
- **Skip to impl-plan** — for small, straightforward changes where upfront tests add little value. Bypasses test-write and test-review.
- **Skip to implement** — for very small changes (a few lines, a single file, a config tweak). Bypasses test-write, test-review, and impl-plan.

These are examples, not an exhaustive menu. A valid skip decision drops a **contiguous prefix** of the pre-implementation phases (test-write → test-review → impl-plan) and enters at a coherent point — every phase downstream of the entry point still runs, and no phase runs without the artifacts its predecessors produce. So "skip test-write but run test-review" is not a valid option (test-review has nothing to review), and neither is skipping impl-plan while keeping the test phases in a way that leaves implement without a plan. Within that constraint, use judgment: the four bullets are the points that come up most often, not the only points you may choose.

**Skipping changes which phases run, not how they run.** Every phase after architect runs via a subagent — the skip decision only determines entry point, not execution mode. The primary agent scaffolds and delegates; it never does phase work itself regardless of which phase it skips to.

**If uncertain whether to skip, ask the user.**

When skipping, write scaffold sections to the plan file before spawning the target phase's subagent. Append the following to `docs/plans/<topic>.md`:

When skipping test-write/test-review (skip to impl-plan):

```markdown
## Tests

> **Skipped.** No tests were written upfront. Follow red-green TDD as you implement —
> write a focused failing test, make it pass, move on. Aim for component-boundary
> behavioral tests (inputs, outputs, observable effects), not exhaustive coverage.
```

When also skipping impl-plan (skip to implement), additionally append:

```markdown
## Steps

> **Skipped.** Work through the architecture methodically — identify affected files, make changes in a logical order, and commit in coherent units.
```

Commit the scaffolded plan, then spawn the implement phase's subagent.

When skipping test-review only (test-write still runs): after test-write completes and passes validation, append `**Review status:** skipped — test-review bypassed by skip decision` to the end of the `## Tests` section in the plan, commit, and proceed to impl-plan.

## Autonomous Phase Orchestration

After the interactive phases and any skip scaffolding, execute the remaining phases sequentially. The phase sequence is:

```
test-write → test-review → impl-plan → implement → review → handle-review → manual-test → cleanup
```

Start from whichever phase the skip decision targets.

### Spawning Phase Subagents

For each phase, spawn a single subagent using the `subagent` tool. Set the subagent's `model` field to the phase's tier from the mapping table below. Tiers (`cheap`, `medium`, `smart`, `frontier`) resolve to concrete models via the machine's tier config. Before building the task string, resolve the target skill's absolute path per Locating Sibling Phase Skills. The task string must contain:

1. **resolved-absolute-path** — the resolved absolute path to the skill file to read and follow.
2. **topic** — the filename slug.

**Task string template:**

```
Read and follow the skill at `<resolved-absolute-path>` for topic `<topic>`.

For clarification, use `board_post` on `local` to ask `@parent`. If blocked, use `wait({})` and check what woke you before continuing.
```

The skill-to-phase mapping:

| Phase | Skill file | Model tier |
|-------|-----------|------------|
| test-write | `skills/test-writing/SKILL.md` | `medium` |
| test-review | `skills/test-review/SKILL.md` | `smart` |
| impl-plan | `skills/impl-planning/SKILL.md` | `smart` |
| implement | `skills/implementing/SKILL.md` | `medium` |
| review | `skills/code-review/SKILL.md` | `medium` |
| handle-review | `skills/handle-review/SKILL.md` | `medium` |
| manual-test | `skills/manual-testing/SKILL.md` | `medium` |
| cleanup | `skills/cleanup/SKILL.md` | `medium` |


### Waiting and Handling Interrupts

After spawning a subagent, call `wait({ agents: "all" })` to wait for completion.

A `<board_post>` mention interrupts the wait. If the wait reports a possible deadlock instead, read the downstream board to identify the blocker. Answer phase questions from the plan, architecture, or brainstorm; ask the user for decisions those artifacts don’t settle. Post the answer on `downstream`, mentioning the phase agent by ID to wake it. If its result is still outstanding, call `wait` again with that agent’s ID.

### MANDATORY: Transition Validation

After each subagent goes idle, validate the expected artifact before proceeding.

**To validate:** run the bundled check script via the `bash` tool, from the artifact root (the cwd), resolving the script from this skill's own directory:

```
npx tsx <absolute path to this skill's directory>/check-transition.ts <phase> <topic>
```

Pass `--root <dir>` when the artifact root is not the cwd.

The script prints `PASS [<phase>] <detail>` or `FAIL [<phase>] <detail>` and exits 0 on pass, 1 on fail, 2 on usage error / unknown phase.

It covers these phases: `test-write`, `test-review`, `impl-plan`, `implement`, `review`, `handle-review`, `manual-test`, `cleanup`. (brainstorm and architect are interactive and have no check.) For the full predicate list, see `check-transition.ts` beside this skill.

When the plan contains `### Interaction Mocks`, the transition check validates every listed HTML path before accepting downstream phases. The cleanup check also rejects a leftover `docs/mocks/<topic>/` directory. Plans without that section have no mock requirement.

**If validation passes:** tear down the subagent and proceed to the next phase.

**If validation fails:** the subagent stopped before finishing. Its last output will be visible to you — read it to understand why it stopped early. Use `board_post` on `downstream` to mention the same agent with the failed check and instructions to continue. Call `wait({ agents: "all" })` again. Do **not** tear down and relaunch — the subagent still holds its full context and is better positioned to resume than a fresh agent starting from scratch.

If the subagent repeatedly goes idle without passing validation (no progress between attempts), escalate to the user with a summary of what the subagent produced, what's missing, and why it appears stuck.

### Handle-Review Skip on Clean Review

After review passes validation, check the review file for open findings before spawning handle-review:

```
grep -c '\*\*Status:\*\* open' docs/reviews/<topic>.md
```

If there are zero open findings, skip handle-review entirely — there is nothing to resolve. Note the skip in your acknowledgment and proceed directly to the Manual-Test Skip Decision.

### Handle-Review Special Case

After handle-review completes and passes validation, read `docs/reviews/<topic>.md` and evaluate the review content:

- If the review contained **structural findings** (wrong module boundaries, missing interfaces, architectural violations) or **multiple major/critical findings**, trigger a re-review cycle:
  1. Delete `docs/reviews/<topic>.md`.
  2. Commit the deletion.
  3. **Resurrect the original review agent** (its `session_id` is in its teardown report) instead of spawning a fresh one. It already holds the plan context and its own findings with their reasoning — fix verification builds on that instead of rebuilding it. Task template:

     ```
     Fixes for your review findings landed in commits since your review (diff from
     the HEAD you reviewed to current HEAD). Re-review scoped to those fixes:
     verify each of your prior findings is resolved, and check the fix diff for
     newly introduced issues. Write a fresh docs/reviews/<topic>.md (the old one
     was deleted) and commit. Do not re-run the full-baseline review or the
     two-pass fan-out. Resurrect your pass subagents for the
     verification, do not do them yourself.
     ```

  4. After that completes and passes validation, **resurrect the original handle-review agent** the same way, with a task pointing at the fresh review file.
  5. Repeat this evaluation.

  If a resurrection fails (e.g., the session is unavailable), fall back to spawning a fresh subagent for that phase.

- Otherwise, evaluate the Manual-Test Skip Decision below.

### Manual-Test Skip Decision

After handle-review stabilizes, decide whether to run manual-test. Manual-testing maintains a persistent smoke suite at `tools/manual-test/PLAN.md` and reusable tools at `tools/manual-test/`, so the per-topic cost is usually small — the default is **run it, even for small changes**. A small change can still break a primary user journey; that's exactly what the smoke suite catches.

Skip only in these narrow cases:

- **Docs-only changes** — README, comments, decision records. Reading the diff is the test.
- **Cannot be exercised in-environment** — production-only paths, CI-only logic, code requiring services the agent can't reach. This is a capability gap, not an optimization — surface it to the user explicitly rather than silently skipping.

If uncertain, ask the user. When skipping, note the reason in your acknowledgment so it's visible in the transcript, and proceed directly to cleanup.

### Manual-Test Phase

When not skipped, spawn a `manual-test` subagent using the skill mapping above. The task string may include focus hints — areas of the change that warrant special scrutiny, or areas to deliberately skip (e.g. unchanged surfaces not touched by this topic).

If manual-testing finishes with *Open Issues* populated in `docs/manual-tests/<topic>.md`, surface that to the user before proceeding to cleanup — they may want to resolve the issues or loop back through earlier phases rather than close out.

## Escalation

The default posture is **proceed autonomously, escalate when uncertain**.

Escalate to the user when:
- A subagent repeatedly goes idle without making progress on the current phase.
- A subagent asks a question you can't answer from the existing artifacts.
- You're uncertain about a skip decision.
- Something unexpected happens that isn't covered by these instructions.

The user can always intervene — they see the subagent activity in real time.

## Key Principles

- **Brainstorm and architect are always interactive.** Don't automate the creative and decision-making phases.
- **One subagent per phase, sequential.** No parallelism across phases — each phase depends on the previous one's artifact.
- **The plan is the source of truth.** Subagents read the plan themselves; don't duplicate plan content in task strings.
- **Continue before retrying.** Mention a stalled subagent with instructions to continue rather than discarding its context by relaunching. Escalate if it can't make progress.
