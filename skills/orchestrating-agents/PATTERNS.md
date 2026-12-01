# Orchestration Patterns

Read the section that matches the selected work shape. Each section defines the topology, communication direction, and completion boundary. Use [COORDINATION.md](COORDINATION.md) for send semantics and blocking rules.

## Fan-out / Fan-in

**Use when:** tasks are independent and the parent can combine their results.

**Topology:** spawn one agent per task. Use no peer channels.

For specialist review, give each reviewer the same artifact and requirements but a distinct review lens. Ask for findings, supporting evidence, and unchecked areas. The parent deduplicates findings and resolves or surfaces disagreements.

**Completion:** the parent receives one result from every task, then performs the synthesis.

## Pipeline

**Use when:** each stage depends on the result of the preceding stage.

**Topology:** connect stages in one direction, such as `a → b → c`. Give each stage a channel to the next stage only.

**Completion:** each stage hands off its result before the next stage starts its dependent work. The final stage returns the pipeline result.

## Collaborative Team

**Use when:** independent work benefits from selective lateral consultation.

**Topology:** give each specialist only the peer channels it needs. Keep the parent as the lead and synthesizer.

**Completion:** each specialist returns its own deliverable. The parent resolves overlap and combines the results.

## Scatter-Gather

**Use when:** several idle specialists can answer the same question and the parent needs their perspectives together.

**Topology:** send blocking requests from the parent to the specialists in one turn. Do not create peer channels unless the specialists must discuss with one another.

**Completion:** the parent receives every response and compares the perspectives.

## Persistent Specialists

**Use when:** the same specialists will receive work repeatedly during the session.

**Topology:** keep an active set of named agents. Send new work to idle agents instead of spawning replacements.

**Completion:** an agent reports its result and returns to idle. Retain the set until the repeated work ends. Read [ADVANCED.md](ADVANCED.md) before teardown or resurrection.

## Iterative Refinement

**Use when:** a producer's result improves through review and revision.

**Topology:** use a parent-driven loop when the parent should mediate each round. Use mutual producer and reviewer channels when the agents can exchange drafts directly.

**Completion:** stop after the reviewer accepts the result or the parent resolves the remaining findings. Return the accepted artifact, not an intermediate draft.

## Builder–Verifier

**Use when:** a separate, independent check justifies its cost.

**Topology:** the parent or a worker builds the artifact. When it is ready, spawn a fresh verifier with `subagent`. Give the verifier the original requirements, artifact, scope, and relevant checks. Ask it to inspect and check the work independently. Require evidence, findings, and unchecked areas.

**Completion:** the verifier checks any revisions. The parent resolves the findings or surfaces those that remain unresolved.

## Best of N

**Use when:** a bounded task benefits from competition and supports a meaningful deterministic automated evaluation. The expected benefit must justify duplicate work.

**Topology:** before spawning, choose the candidate count and budget. Define the common starting state, fixed evaluator, pass criteria, selection rule, and tie-breaker. Give each agent the same task. If candidates edit files, isolate them in worktrees or equivalent copies of the same starting state. Include needed user changes. A separate `cwd` alone is not isolation. Keep a trusted evaluator outside the candidate workspaces. Verify it is unchanged, then run it against each candidate.

**Completion:** evaluate every candidate with the same checks. Select among passing candidates using the stated criteria or report a tie. Integrate any winner without overwriting unrelated work. Passing tests are a gate, not proof of correctness. If none pass, report that no candidate won.

## Model Council

**Use when:** a consequential decision benefits from independent proposals by different model families.

**Topology:** select concrete models from different families, accounting for persona pins and session-wide model overrides. Confirm the resolved models span different families. Give each model the same requirements and collect its proposal before sharing the others. Then ask each to critique the other proposals and rank all options with reasons. If model diversity is unavailable, disclose the limitation and choose another topology or ask the user.

**Completion:** synthesize the evidence, trade-offs, rankings, and unresolved disagreements. A vote is input, not proof. Leave decisions that require user judgment to the user.

## Adversarial Debate

**Use when:** a decision benefits from opposing positions that must engage with each other.

**Topology:** assign each agent a position and give the positions peer channels. A full mesh fits two or three positions. Use a smaller topology for more positions.

**Completion:** each agent states its final position and either concedes or records the unresolved impasse. The parent makes the decision.
