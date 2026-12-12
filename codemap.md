# Codemap

## Overview

`alenna-pi` is a personal Pi package for the CLI and Pimote. Pi loads raw TypeScript extensions alongside Markdown skills, prompts and agent definitions. The package supplies the development workflow, in-process subagent trees, prompt customization, interactive and remote tools, model providers and quota enforcement.

```mermaid
graph LR
  Workflow --> Subagents
  Workflow --> Playbooks
  Playbooks --> Subagents
  Subagents <--> Identity
  Subagents --> Shared
  Interactive --> Subagents
  Interactive --> Shared
  Web --> Shared
  SSH
  Providers --> Shared
  Quotas --> Subagents
  Quotas --> Shared
  Package --> Quotas
```

### Key Flows

```mermaid
sequenceDiagram
  participant W as Workflow
  participant S as Subagents
  participant I as Identity
  W->>W: Brainstorm and architect with the user
  loop Each selected autonomous phase
    W->>S: Spawn with phase skill, workspace and handoff paths
    S->>I: Resolve cwd persona before constructing child
    I-->>S: Workspace declaration or fallback to spawn definition
    S->>S: Bind child runtime, post assignment and track result
    S-->>W: Deliver via await or transcript notice unless held
    W->>W: Validate artifacts before advancing
  end
```

```mermaid
sequenceDiagram
  participant P as Package
  participant Q as Quotas
  participant S as Subagents
  participant M as Providers
  P-->>Q: Package quota sources keyed by Pi provider ID
  Q->>Q: Match registered providers and refresh usage snapshots
  Q->>S: Resolve session tree store for bypass
  alt Applicable limit blocks request
    Q-->>Q: Return quota error
  else Request allowed
    Q->>M: Forward stream to wrapped provider
    M-->>Q: Assistant usage feeds spend ledger and footers
  end
```

## Modules

### Workflow

Autoflow coordinates an artifact-driven development pipeline, invoked explicitly or on the first plain message of an opted-in fresh root session.

**Responsibilities:** interactive brainstorming and architecture including UI mock handoffs, phase selection and plan scaffolding, delegated test writing and review, implementation planning and execution, code review and resolution, manual smoke testing, cleanup and decision extraction. `check-transition.ts` validates handoffs; `workspace.ts` checks per-repo baselines and commit reachability. Multi-repo detection includes Pimote hub markers; only multi-repo runs load `HUB.md`.

**Dependencies:** Subagents for child-session detection, phase workers and review teams; Playbooks for design and decision records; Git for workspace evidence.

**Files:**
- `extensions/autoflow-autostart/**`
- `skills/autoflow/**`
- `skills/brainstorming/**`
- `skills/architecting/**`
- `skills/test-writing/**`
- `skills/test-review/**`
- `skills/impl-planning/**`
- `skills/implementing/**`
- `skills/code-review/**`
- `skills/handle-review/**`
- `skills/manual-testing/**`
- `skills/cleanup/**`
- `docs/brainstorms/**`
- `docs/plans/**`

### Playbooks

Standalone skills and slash-command prompts guide work outside the full pipeline.

**Responsibilities:** codemaps, debugging, decision records, domain glossaries, module and function design, architecture review, skill and tool design including portable schemas. Prompts cover features, autonomous goals, experiments, conflict resolution, tidying, parallel Sicko audits and Pi SDK upgrade assessment.

**Dependencies:** Subagents for delegated investigations and audits.

**Files:**
- `skills/codemap/**`
- `skills/debugging/**`
- `skills/decision-records/**`
- `skills/domain-modeling/**`
- `skills/codebase-design/**`
- `skills/improve-code/**`
- `skills/skill-writing/**`
- `skills/tool-design/**`
- `prompts/**`
- `docs/decisions/**`

### Subagents

A local extension runs persistent teams of SDK child sessions inside the parent process.

**Responsibilities:** root and child scopes (`scoped-extension.ts`, `session-owner.ts`), definition discovery, model tiers and tree-wide `/fmodel`, tool policies, fork, spawn, teardown, resurrection and restore (`agent-set.ts`, `managed-child-session.ts`, `persistence.ts`). Each child has its own model runtime. `team-board.ts` and `board-tools.ts` handle membership, ordered posts and mentions; `tree-waits.ts` wakes the nearest waiting coordinator when a subtree stalls; `turn-coordinator.ts`, `settlements.ts` and `settlement-receipts.ts` handle notifications, durable holds and transcript-confirmed result delivery separately. `agent-session-registry.ts` and `control-port.ts` guard live child access. `provider.ts` exposes topology, borrowed sessions, controls, progress and board history to Pimote; presenters cover live and legacy transcripts. `session-usage.ts` forwards descendant usage into Pi totals, independently of manager and quota accounting. Includes TUI status, idle-reap activity reporting, orchestration guidance, scout, web researcher and opt-in auditor definitions.

**Dependencies:** Pi SDK for sessions and built-ins, Identity for the workspace declaration parser, Shared for tool results and tree state contracts, `@pimote/sdk/subagents` and `@pimote/sdk/activity` for root provider registration and activity polling. Child lifetime and result delivery do not require an open Pimote view.

**Files:**
- `extensions/subagents/**`
- `agents/**`
- `skills/orchestrating-agents/**`
- `skills/specialist-design/**`
- `docs/pi-internals/**`
- `tools/manual-test/model-tiers/**`
- `tools/manual-test/resume-restore/**`

### Identity

Compose and inspect the system prompt for root and child sessions.

**Responsibilities:** load `kind: persona` only from the current directory’s `AGENTS.md`, prefer it wholesale over a spawned persona, bind root model and tools on session boundaries, reapply persona body and skills per run, suppress duplicate context and render override notices. Explicit system prompts take precedence. `host-patch.ts` enables a preamble override in SDK and CLI prompt builders for subsequent starts; incompatible or not-yet-patched hosts use a stacked section. Model overlays match global and trusted ancestor `AGENTS.*.md` by model glob. `/sysprompt` shows the last rendered prompt or projects the persona before the first turn; the docs extension contributes the configuration reference path.

**Dependencies:** Subagents for child markers, tool policy and model tiers; Pi structured prompt sections and host prompt builders.

**Files:**
- `extensions/persona-workspaces/**`
- `extensions/model-prompt-overlays/**`
- `extensions/print-prompt/**`
- `extensions/my-pi-docs/**`
- `docs/extensions.md`
- `docs/manual-tests/**`
- `tools/manual-test/persona-workspaces/**`

### Interactive

UI tools and commands manage user decisions, local edits and Git-backed sessions.

**Responsibilities:** `ask_user` terminal choices and notes, selection fallback including solo answers and shared votes on supporting Pimote bridges, `user_edit` editor saves and file creation, `set_session_name` guarded by the previous name, `/nprompt` project template scaffolding and editing, `/worktree` creation, stash transfer, cross-directory session continuation, resume, merge handoff and cleanup.

**Dependencies:** Pi UI, session and file mutation APIs, Git CLI, Shared for argument normalization and lookup checks, Subagents for the field reader in `user-edit` and headless child UI policy.

**Files:**
- `extensions/ask-user/**`
- `lib/components/**`
- `extensions/user-edit/**`
- `extensions/session-name/**`
- `extensions/new-prompt/**`
- `extensions/worktree/**`

### Web

`web_search` discovers URLs and `web_fetch` retrieves bounded page content for models and codemode scripts.

**Responsibilities:** Brave result normalization, domain filters, deduplication and memory caching, URL and redirect safety checks, bounded concurrent requests with retries, content-type handling, article extraction and quality checks, disk page cache, offset continuation and `findText` passages, structured results and smoke probe.

**Dependencies:** Shared for tool registration, Brave Search API (`BRAVE_API_KEY`), jsdom, Readability, Turndown and GFM plugin.

**Files:**
- `extensions/web-tools/**`
- `types/jsdom.d.ts`
- `docs/research/**`

### SSH

Session-bound remote shell and file tools leave Pi’s built-in operations local.

**Responsibilities:** `ssh_open` and deferred helpers, one OpenSSH connection, persistent Bash state, separate file channels with a fixed base directory, tool adapters, timeout and session shutdown.

**Dependencies:** Pi tool operations, Unix OpenSSH with verified host keys and noninteractive credentials, remote Bash 4.4+.

**Files:**
- `extensions/ssh-tools/**`
- `tools/manual-test/ssh-tools/**`

### Providers

Register the `llmgateway` and `mock` chat providers independently of quota policy.

**Responsibilities:** LLM Gateway DevPass authentication, `/v1/models` conversion, one-hour catalog reuse and offline restore, Pi OpenAI Completions transport. Mock echoes input or validates transcript-scoped scenarios and streams responses, tool calls, usage and cancellation through the normal agent loop.

**Dependencies:** Pi provider, model cache and streaming APIs, Shared for catalog lookup checks, `LLMGATEWAY_API_KEY` for Gateway requests.

**Files:**
- `extensions/llm-gateway/**`
- `extensions/mock-provider/**`

### Quotas

Attach usage monitoring and stream guards to existing Pi providers by ID without registering models.

**Responsibilities:** trusted package discovery and policy overrides, out-of-process source polling (`runner.mjs`), shared in-flight refreshes, atomic snapshots and model membership, spend ledger reconciliation and live footer updates, soft and hard limits, tree-scoped soft bypass and `/quota`. `impls/` maps DevPass monthly and premium pools, OpenAI Codex account usage windows with configured dollar budgets, and Copilot monthly AI credits to the source contract in `lib/types.ts`.

**Dependencies:** Pi package metadata and registered providers, Subagents for scoped stores and process slots, Shared for the tree-store interface, jiti for source loading, service endpoints and credentials including a separate Codex OAuth file. Gateway attaches by ID, not by importing Providers.

**Files:**
- `extensions/quota-providers/**`
- `tools/manual-test/quota-providers/**`

### Shared

Small contracts and helpers used across extensions.

**Responsibilities:** normalize empty optional tool parameters before validation (`tool-args.ts`), middle-truncate model text and retain full output in a temporary file (`truncate.ts`), fail explicitly on missing expected values (`required.ts`), define the session-tree key/value interface implemented by Subagents.

**Dependencies:** Pi tool and file mutation APIs.

**Files:**
- `lib/*.ts`

### Package

Package discovery, local development and verification entry points.

**Responsibilities:** register Pi resource directories and `pi.quotaProviders` source paths, pin the registry SDK, optionally link a local Pimote SDK without changing the lockfile, configure typechecking, linting, Vitest and hooks, index live manual-test journeys. The registered themes directory is a placeholder.

**Dependencies:** Quotas for source entry points, Pi package loader, npm and the published `@pimote/sdk`; a sibling Pimote checkout is only needed for the local link workflow.

**Files:**
- `package*.json`
- `.npmrc`
- `.husky/**`
- `tsconfig.json`
- `oxlint.config.ts`
- `vitest.config.ts`
- `scripts/**`
- `docs/conventions.md`
- `docs/local-pimote-sdk.md`
- `tools/manual-test/*.md`
- `themes/**`
