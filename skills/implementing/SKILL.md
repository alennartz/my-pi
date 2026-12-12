---
name: implementing
description: "Execute an implementation plan — directly for small plans, or by orchestrating module-aligned workers for larger ones. Use when there's a plan ready to build. Requires a plan with steps in docs/plans/<topic>.md — if the plan doesn't exist or has no steps, suggest the impl-planning skill first."
disable-model-invocation: true
---

# Implementing

## Multi-Repo Workspaces

If a top-level child of this workspace carries `.git`, read `../autoflow/HUB.md` before the first step and follow its obligations for this phase.

## Overview

Take a fully planned `docs/plans/<topic>.md` and execute it. For small plans, work through the steps sequentially yourself. For larger plans, become a phase-level orchestrator: group work by module, spawn workers on a shared board, and manage plan status and commits while workers write the code.

The plan is the source of truth. The architecture section is inviolable. The steps define the scope. Your job is faithful execution with enough judgment to handle the messy reality of code without changing what the plan set out to do.

## Process

### 0. Read the Plan and Codemap

Before touching any code:

1. **Read `codemap.md`** at the repo root. This gives you broad context beyond what the plan references directly.

2. **Read `docs/plans/<topic>.md`** — the full plan: architecture section and steps. If the plan file doesn't exist or has no steps, stop and tell the user. Suggest running the impl-planning skill first (or the architecting skill if no plan file exists at all).

3. **Read the Tests section.** The plan file's `## Tests` section lists test files written against the architecture's interfaces. These files are **immutable** — read them to understand the behavioral expectations, but do not modify them. If the plan contains `### Interaction Mocks`, read every listed HTML file before coding. Treat the approved mocks as the visual and interaction oracle for UI states, flows, and appearance. When a mock is lower fidelity than the existing UI, use judgment and preserve the existing UI's refinement, style, and iconography unless an explicit instruction requires changing them. The implementation's job is to make these tests pass without drifting from those mocks.

4. **Find your starting point.** Scan the steps for the first one that isn't `done`. Start there. This makes the skill naturally resumable after interruptions or blocks.

### 0.5. Stamp the Starting Commit

If the plan file does not already have a `pre-implementation-commit` field, add one immediately after the `## Steps` heading:

```
**Pre-implementation commit:** `<current HEAD hash>`
```

Use the full 40-character hash. This marks the baseline for code review — everything after this commit is implementation work. Commit this change with the plan file on the first step's commit (don't create a separate commit just for the stamp).

### 0.75. Assess Plan Scope

Estimate the plan's footprint from its steps — how many files are touched, roughly how many lines of change. This is a judgment call, not a hard gate.

- **Small plans** (≤ 5 files, under ~300 lines of change) — proceed with **direct execution** (section 1a). The overhead of spawning workers isn't worth it.
- **Larger plans** — proceed with **orchestrated execution** (section 1b). The primary becomes an orchestrator and never reads source files or writes code directly.

### 1a. Direct Execution

For small plans. Work through each pending step in order:

1. **Mark the step `in progress`** in the plan file.
2. **Do the work.** Trace the change's reach first — every caller, test, fixture, config, and export it touches, and what it could break. Then write code, create files, make the changes the step describes. Default to pure functions with explicit argument passing. Shared immutable state (config, constants, frozen structures) is fine. If you're about to introduce shared mutable state — even for a micro-design decision the plan didn't address — flag it to the user before proceeding.
3. **Verify.** Run the step's verify check. Layer on cheap smoke checks (compilation, type checking, specific unit tests) as you see fit. **Running the test suite from the Tests section is the primary success criterion** — "done" means all tests pass. Save full integration tests for natural breakpoints or the final step, but run the plan's tests early and often.
4. **If verification fails,** try to fix it. Adapt, debug, iterate. If you resolve it, carry on. If you can't — you're going in circles or genuinely stuck — mark the step `blocked` with an explanation, commit that state, and stop.
5. **Mark the step `done`.**
6. **Commit.** Each commit includes the code changes and the updated plan file. Write a real commit message describing what the commit does — not a formulaic template.

### 1b. Orchestrated Execution

For larger plans. The primary orchestrates; workers write code.

1. **Group pending steps by module alignment.** Use the architecture section and codemap to identify which steps touch which modules. If the plan lists Interaction Mocks, identify which workers own each mock-backed flow and require those workers to read the linked mocks before coding. Identify inter-step dependencies — where one step's output (an interface, a type, a file) is needed by another.

2. **Spawn a collaborative team.** Assign modules and name dependencies in each brief. **Model inheritance is mandatory:** the implementing session's model and thinking level are authoritative for every worker. Omit each worker's `model` field completely. Never select or write `cheap`, `medium`, `smart`, `frontier`, or a concrete model ID for a worker, even for mechanical steps. The plan and tests are the worker specification, so task difficulty does not justify a tier override. Before submitting the tool call, check that no worker item contains a `model` field. An inherited `frontier` model is correct when the implementing session itself uses `frontier`; that is inheritance, not worker selection. Keep task strings lean — point workers at the plan file and tell them which steps they own. Include peer context so they can coordinate dependencies. Example task: *"Read `docs/plans/<topic>.md` and `codemap.md`. If the plan lists Interaction Mocks, read every linked mock before coding. You own steps 3–4. Agent `backend` is doing steps 1–2 — if you need their output, mention `@backend` on the upstream board and ask for a mention when it’s ready. Do not edit the plan file or commit."* Workers read the plan themselves and get full context (architecture, all steps) rather than a regurgitated excerpt. The plan is the source of truth; don't duplicate it in the task string.

3. **Workers execute.** Same discipline as direct mode: trace what the change must reach, take the smallest change that works. Each worker writes code, runs its step's verify check (including the test suite from the Tests section — **all tests passing is the primary success criterion**), and finishes. Workers use `board_post` on `upstream` to mention teammates who need a contract or interface, or `@parent` if verification fails or they get stuck. Use `board_wait({})` only when blocked. Workers do not edit the plan file or commit. The primary decides whether to intervene, mark the step `blocked`, or tear down the group — same judgment as the direct path: try to fix it, stop when stuck.

4. **Track progress.** Collect results via `await_agents` or idle notices and mark steps done as they finish. Answer worker questions on `downstream`, mentioning the worker. Resume waiting for outstanding results after a board interruption. If a worker reports failure and the primary can't resolve it, mark the step `blocked` with an explanation, tear down the group, commit the current state, and stop.

5. **Commit when workers finish.** Wait for every worker's final result. Run any cross-cutting verification (type checks, tests), update plan status, commit all changes (code + plan updates) together, and decide the next phase. Don't read the source files workers wrote — that's what the code-review phase is for.

6. **Slice into phases for control.** On larger plans, don't try to run everything in one group. Slice the work into phases — groups of steps that form a natural unit. After each phase: review, commit, course-correct, engage the user if needed. Workers coordinate dependencies within each phase.

### 2. Handling Reality vs. Plan

Code doesn't always match what the planner predicted. Navigate mismatches using this hierarchy:

- **Architecture and approved mocks** — architecture and the explicitly settled parts of approved mocks are hard constraints. Module boundaries, interfaces, patterns, technology choices, and every linked mock's intended flows, states, affordances, and explicit visual changes are contracts. A mock's incidental simplification is not a style mandate. When a mock is lower fidelity than the existing UI, preserve the existing UI's refinement, style, and iconography unless an explicit instruction requires changing them. If reality conflicts with an explicit architectural or mock requirement, stop and surface it to the user. In orchestrated mode, workers mention `@parent` on `upstream`. The primary relays the conflict to the user, then mentions the affected workers on `downstream` with the decision.
- **Tests are immutable** — if a test seems unsatisfiable — the expectation appears wrong, contradictory, or impossible to implement against — escalate to the human rather than modifying the test. Tests were reviewed and approved before implementation planning; changing them requires human judgment.
- **Step sequence and scope** — soft constraint. Don't reorder, skip, or add steps without surfacing it to the user. If a step is unnecessary or a new step is clearly needed, say so rather than silently adjusting.
- **Step implementation details** — flexible. Method names are slightly different, a file moved, an extra import is needed, a type is shaped differently than expected. Adapt and keep moving. This is normal.

When in doubt: if you're changing *what* gets done, stop and talk to the user. If you're changing *how* it gets done, use your judgment.

## Key Principles

- **Small plans, direct execution** — if it's ≤ 5 files and under ~300 lines, just do it yourself. Don't over-orchestrate.
- **Large plans, orchestrate** — the primary never reads source files or writes code. Workers do the work; the primary manages flow, plan status, and commits.
- **Workers don't edit the plan or commit** — the primary owns the plan file and the git history. Workers return final text; the primary records progress.
- **Workers resolve dependencies, phases are for control** — inter-step dependencies are handled by worker-to-worker communication. The primary slices work into phases for its own ability to review, commit, and course-correct.
- **One shot** — drive through the full plan without stopping for scheduled reviews. Interrupt when you discover something the plan didn't decide — an architecture conflict, a scope change, a design choice that wasn't anticipated. If the plan needs frequent interrupts, the plan is the problem.
- **Architecture is inviolable** — the architecture section is a hard contract. Steps flex; architecture doesn't.
- **Smallest change that works** — take the first option that fully works: an existing helper, used the way surrounding code does; else stdlib or a platform feature; else an installed dependency; else the minimum new code. Between equal-size options, take the one correct on edge cases. No speculative abstraction, options, config, or "for later" code. The shortest working diff wins, once you know everything it must touch.
- **Fix root causes** — a bug fix greps every caller of the function it touches, then fixes the cause once in the shared code. Moved or merged code keeps its error handling and validation.
- **Never cut** — trust-boundary validation, error handling that prevents data loss, security, accessibility.
- **Comments say why** — only what the code cannot show, one line.
- **Function-level discipline** — whoever writes code (you or a worker) reads the **codebase-design** skill's `FUNCTIONS.md` and follows it: pure functions by default, deliberate mutation points, honest names, one operation one function. Include it in every worker brief.
- **Verify early and often** — cheap checks after every step. Expensive checks batched. The plan's verify field is the floor, not the ceiling.
- **Commit per phase** — in direct mode, commit per step. In orchestrated mode, commit when all workers have finished and the phase is complete. Real commit messages.
- **Resumable** — start from the first step that isn't done. Interruptions are cheap.
- **Best effort on errors** — try to fix problems. Stop when stuck, not after a fixed retry count.
- **Don't expand scope** — execute what the plan says. No bonus features, no "while I'm here" refactors.
- **Read only what you need** — the plan and codemap are your primary context. Don't speculatively read files. In orchestrated mode, the primary shouldn't need to read source files at all — that's what workers are for.
- **Pure functions by default** — default to pure functions with explicit argument passing. Shared immutable state is fine. If you're introducing shared mutable state the plan didn't call for, surface it to the user before proceeding.
