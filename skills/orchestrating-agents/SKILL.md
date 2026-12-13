---
name: orchestrating-agents
description: "Plan and coordinate subagent work when a task is context-heavy, parallelizable, specialist-driven, or explicitly delegated. Covers delegation decisions, task briefs, topology, communication, and child-session lifecycle."
---

# Orchestrating Agents

Delegate to preserve context, parallelize independent work, or use specialist focus. A child absorbs heavy tool work and returns a compact result. Child sessions persist with the parent session. `teardown` has semantic effect, so treat children as managed sessions rather than disposable processes.

## 1. Decide whether to delegate

Delegate when the work:

- involves many files, a large implementation, or a complex investigation;
- contains independent tasks that can run in parallel;
- benefits from a focused specialist or a separate tool scope; or
- is explicitly delegated by the user.

Work directly when the work is small, sequential with heavy shared context, or needs the parent conversation in full.

**Complete when:** the choice has a concrete reason.

## 2. Frame each task

**Relay** only when the user clearly intended a message for that agent (“tell it this…”). The message itself is the entire brief. Pass it along as written, with at most light grammar fixes unless the user asked for exact wording.

**Otherwise, write the brief in your own words.** Give the agent one independently verifiable deliverable. Include the scope, constraints, and expected result relevant to its part of the work. Point to existing plans, specifications, or reviews rather than copying them.

**Complete when:** each agent gets either the message meant for it alone or a focused assignment. Omit secrets in both cases.

## 3. Select the smallest topology

Match each phase's dependency shape to one pattern:

| Work shape | Pattern |
| --- | --- |
| Independent tasks or review lenses | Fan-out / fan-in |
| Ordered handoff | Pipeline |
| Lateral consultation | Collaborative team |
| Simultaneous opinions from idle agents | Scatter-gather |
| Repeated requests to the same specialists | Persistent specialists |
| Produce, review, revise | Iterative refinement |
| Build, then verify independently | Builder–verifier |
| Competing candidates with a shared evaluation | Best of N |
| Diverse models propose and critique a decision | Model council |
| Opposing positions | Adversarial debate |

After selecting a shape, read its section in [PATTERNS.md](PATTERNS.md) before spawning. For multi-phase work, pass each phase's accepted artifact and evidence to the next. A larger task can combine a model council, implementation, independent verification, and specialist review. Include only phases justified by the task.

**Complete when:** one pattern explains every dependency between the agents in each phase.

## 4. Design the group

One parent and its direct children share a team board. Assignments are visible to that team. Name the agents whose work depends on each other and specify what each must hand off.

Leave `agents[].model` unset unless a deliberate model choice helps. Read [MODEL-SELECTION.md](MODEL-SELECTION.md) before choosing an explicit model or persona. A persona marked `invocation: explicit` is opt-in: use it only when the user explicitly requests its narrow specialty or audit, never for a generic review. Read [ADVANCED.md](ADVANCED.md) before setting `cwd`, retaining agents across turns, tearing down or resurrecting them, or letting a child spawn descendants.

**Complete when:** the pattern, handoffs, model choices, cwd choices, and lifecycle plan are explicit.

## 5. Coordinate and collect results

Read [COORDINATION.md](COORDINATION.md) before posting or waiting. Use board mentions for questions and handoffs. Collect final results through idle notices or `wait({ agents: "all" })`.

**Complete when:** the parent has every result needed for synthesis.

For reusable agent definitions, read [specialist-design](../specialist-design/SKILL.md).