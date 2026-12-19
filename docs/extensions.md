# my-pi extension and configuration reference

This document is the user-facing reference for the extensions shipped by `my-pi`.
Read it before changing extension behavior. Read `codemap.md` for module ownership
and source paths. Read pi's own documentation for the host extension API.

## How configuration is layered

`my-pi` is a pi package. The root `package.json` registers `./extensions`,
`./skills`, `./prompts`, `./themes`, and `./agents` as package resources.
Every prompt contribution composes through pi's structured prompt options, so
extension load order carries no correctness weight. Extensions are raw
TypeScript. Pi loads them at runtime. There is no build step.

Unless an extension says otherwise, the pi agent directory is `~/.pi/agent`.
Pi's `PI_CODING_AGENT_DIR` setting changes that directory for extensions that use
pi's agent-directory helper. A project-local file normally lives under the
current project's `.pi/` directory or in the current working directory.

Configuration is not one shared schema. Each extension owns its files, fields,
defaults, and failure behavior. Unknown fields are ignored only where the
extension says so.

## Configuration at a glance

| Extension or feature | Configuration surface | Main options |
| --- | --- | --- |
| Autoflow autostart | `~/.pi/agent/autoflow.json` | `autoStart`, `command` |
| Subagent model tiers | `~/.pi/agent/model-tiers.json` and `.pi/model-tiers.json` | `cheap`, `medium`, `smart`, `frontier` |
| LLM Gateway provider | Environment and pi provider ID | `LLMGATEWAY_API_KEY`, provider ID `llmgateway` |
| Mock provider | Pi model selection and prompt | `mock/mock`, scripted chat responses |
| [Quota attachments](#quota-attachments) | Package `pi.quotaProviders`, optional `~/.pi/agent/quota-providers.json` | Source registration, source settings, and policy overrides |
| Workspace personas | `<cwd>/AGENTS.md` | `kind`, `name`, `icon`, `description`, `tools`, `model`, `skills`, body |
| Model prompt overlays | `AGENTS.<model>.md` files | `models` front matter and Markdown body |
| Subagent definitions | `~/.pi/agent/agents`, `.pi/agents`, package `pi.agents` | `name`, `description`, `icon`, `invocation`, `tools`, `model`, `skills`, body |
| Web tools | Environment and cache location | `BRAVE_API_KEY`, `PI_CODING_AGENT_DIR` |
| SSH tools | OpenSSH configuration and `ssh_open` | Host alias, base directory, Bash path |
| Prompt template creator | `/nprompt <name>` | Project-local `.pi/prompts/<name>.md` |

The remaining extensions have no configuration file. They expose behavior or
commands: `worktree`, `session-name`, `print-prompt`,
`ask-user`, `user-edit`, `new-prompt`, and the core `subagents` orchestration tools.

## Autoflow autostart

Create `~/.pi/agent/autoflow.json` to opt into rewriting the first plain user
message of each new root session as an autoflow invocation:

```json
{
  "autoStart": true,
  "command": "/skill:autoflow"
}
```

Options:

- `autoStart` is a boolean. It defaults to `false`.
- `command` is a slash command. It defaults to `/skill:autoflow`.
  It must start with `/` and contain no surrounding whitespace.

A missing or unreadable file disables autostart. Invalid JSON or invalid fields
use the defaults and emit a warning. Resumed, forked, and subagent child
sessions do not autostart.

## Subagent model tiers

The subagents extension accepts four advertised tier names: `cheap`, `medium`,
`smart`, and `frontier`. Map them to available model IDs with JSON files:

```json
{
  "cheap": "provider/fast-model",
  "medium": "provider/balanced-model",
  "smart": "provider/strong-model:xhigh",
  "frontier": "provider/frontier-model"
}
```

- Global configuration: `~/.pi/agent/model-tiers.json`.
- Project configuration: `<cwd>/.pi/model-tiers.json`.
- The project file overlays the global file for matching tier names.
- Only the four known keys with string values are used. Bad files and entries
  are ignored without throwing.
- A configured model must be available in pi's model catalog. An unavailable
  model falls back to the session default.
- A model may use pi's thinking suffixes: `off`, `minimal`, `low`, `medium`,
  `high`, `xhigh`, or `max`, for example `provider/model:xhigh`.

Tier names work in `subagent` model arguments and agent-definition `model`
fields. Omit `model` to inherit the current session's model and thinking level.
A concrete model ID passes through unchanged. Resurrect also accepts a
`model`, resolved by the same precedence as spawning: the persona `model` pin
wins, then the explicit value, then the model the session last ran on. A
resurrected agent that declares nothing keeps its persisted concrete model.

`/fmodel <model>` in a root session forces every subagent in that session tree
onto one model, ahead of persona pins and explicit arguments. A `:<level>`
suffix carries effort and outranks the level a fork or pin would otherwise
bind. The force lasts for the session and is never persisted. Run `/fmodel`
with no argument to clear it.

## LLM Gateway provider

The `llm-gateway` extension registers the normal pi provider ID `llmgateway`.
It uses the OpenAI Completions API at `https://api.llmgateway.io/v1` and sends
`LLMGATEWAY_API_KEY` as a bearer key. Set the key before starting pi:

```sh
export LLMGATEWAY_API_KEY="..."
```

The provider fetches `/v1/models` when its stored catalog is missing, older than
one hour, or explicitly refreshed. It restores a fresh catalog without a
network request and restores the stored catalog when network access is disabled.
The provider owns model discovery and streaming. For quota policy, see
[DevPass quota setup](#built-in-devpass-quota-source).

Use `llmgateway` in pi settings and model references. The provider ID replaced
`devpass-openai-completions`. Migrate existing references before resuming old
sessions:

1. Set `defaultProvider` to `llmgateway` in pi settings.
2. Replace `devpass-openai-completions` with `llmgateway` in the pi model store
   (`<agentDir>/models.json`) and session JSONL records.
3. Keep model IDs unchanged. Only the provider ID changed.

The migration applies to session and model-store data.

## Mock provider

Select `mock/mock` with `/model` or start pi with `--model mock/mock`. The model
requires no credentials or network access. It does not change the default model.
Plain text echoes unchanged. Input images are ignored.

A prompt whose first line is exactly `mock:` describes scripted model responses:

```text
mock:
thinking ["Checking", 200, " both files."]
tool read {"path":"README.md"}
tool read {"path":"package.json"}
next
text "Done."
```

Each `tool` line creates a tool call in the same response. **Pi runs real tools**
with their usual permissions, validation, and hooks. The provider adds no
sandbox. After the tool results, `next` selects the following response. Each
response before `next` must contain a tool call. When a script ends after a tool
call, the follow-up response is empty. A new user message starts a new script.

Each nonempty line after the header is one directive. Indent and blank lines are
ignored. Strings and objects use JSON syntax.

| Directive | Behavior |
| --- | --- |
| `text <value>` | Add a text block. |
| `thinking <value>` | Add a thinking block. |
| `tool <name> <value>` | Add a tool call with object arguments. |
| `wait <milliseconds>` | Pause before the next event. |
| `usage <object>` | Set usage and cost for this response. |
| `stop <reason>` | Set the successful stop reason: `stop`, `length`, or `toolUse`. |
| `error <string>` | End the script with an error. |
| `abort <string>` | End the script with an aborted response. |
| `next` | Start the next response. |

Text and thinking values are JSON strings or arrays of strings and pauses in
milliseconds. Each string in an array produces a streamed chunk. Tool arguments
are a JSON object or an array of chunks that concatenate to a JSON object. For
example, `tool read ["{\"path\":", 100, "\"README.md\"}"]` streams the
arguments in two chunks. Pauses are nonnegative integers up to 2147483647 ms.
Cancelling the run interrupts a pause.

Usage accepts nonnegative safe-integer counts `input`, `output`, `cacheRead`,
`cacheWrite`, `cacheWrite1h`, `reasoning`, `imageOutput`, and `totalTokens`.
Its `cost` object accepts nonnegative finite numbers `input`, `output`,
`cacheRead`, `cacheWrite`, and `total`, plus the boolean `totalFromProvider`.
Missing values are zero, except omitted totals are calculated from their
components. If a calculated total exceeds its allowed range, the script is
invalid. Use at most one `usage` and one `stop` per response. By default, a
response with tool calls stops with `toolUse`; other responses stop with
`stop`. `error` and
`abort` must be the last directive and cannot share a response with `stop`.

The provider validates the entire script before emitting any scripted content.
If any directive is invalid, it echoes the original input and runs no tools.
Scripts belong to their conversation and do not consume a shared response queue.

## Quota attachments

At session start, the quota extension discovers package sources and matches them
to registered Pi providers by ID. It does not register providers or discover models.
A match uses the default policy even if the config file or provider entry is absent.

Use `~/.pi/agent/quota-providers.json` only for policy overrides or source settings.
For example, to skip Copilot quota tracking and enforcement:

```json
{
  "providers": {
    "github-copilot": {
      "enabled": false
    }
  }
}
```

The top-level `providers` value must be an object keyed by Pi provider ID.
The extension passes fields other than policy fields to the source. Remove
any legacy `module` field. The package registration now selects the source.
Run `/reload` or restart Pi to apply policy changes.

For progress-only soft quota tracking, set `enforceSoftCap` to `false` for the
provider. This keeps quota polling, usage accounting, progress bars, pace
markers, and `/quota` status active without requiring `/quota bypass on`:

```json
{
  "providers": {
    "github-copilot": {
      "enforceSoftCap": false
    }
  }
}
```

Unlike `enabled: false`, this option disables only soft-cap enforcement.
`enforceHardCap` remains independent. When `enforceHardCap` is `true`, quota
exhaustion still blocks requests, even with soft-cap enforcement disabled or
session-tree bypass active. With soft-cap enforcement disabled, the footer and
`/quota` omit the `soft cap` label. Progress bars and pace colors stay active.
Hard-cap status remains independent of enforcement.

| Field | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Set to `false` to skip the quota source without disabling the Pi provider. |
| `bypassAllowed` | `true` | Allows `/quota bypass on` to bypass the soft cap for the current session and its subagents. |
| `lookaheadHours` | `6` | The soft cap uses the spending pace this many hours ahead. |
| `maxPollSeconds` | `300` | Cached usage can trigger a new poll after this many seconds. Missing data and expired windows can also trigger polls. |
| `enforceSoftCap` | `true` | Set to `false` to stop soft limits from blocking requests while keeping quota tracking and status active. |
| `enforceHardCap` | `false` | Set to `true` to block requests at quota exhaustion. Bypass does not override this cap. |

**The default policy can block requests above the soft cap.** If the JSON or
a provider entry is malformed, the extension warns and ignores the invalid override.
The config and cache use the agent directory set by `PI_CODING_AGENT_DIR`.
The cache lives under `<agentDir>/cache/quota-providers/<provider-id>/`.

Sessions in one process share one in-flight usage poll per provider and agent directory.
A completed poll or assistant message updates every session footer showing that provider, including idle Pimote sessions.
Headless subagents contribute spend without a footer. Each session uses its own model's limits.
Bypass stays scoped to the agent tree. Separate pi processes still coordinate through the disk cache and ledger.

The footer and `/quota` show the active model's limit with the least dollar
headroom. The bar shows spend against the limit. `│` marks the spend expected
at a steady pace through the reset. The bar color indicates the current spend:

- Blue: below half of the pace.
- Green: from half of the pace through the pace.
- Yellow: above the pace but below halfway from the pace to the limit.
- Red: at or above that halfway point.

Colors are independent of soft-cap and hard-cap enforcement.

### Built-in DevPass quota source

`extensions/quota-providers/impls/devpass-quota.ts` is a quota source for the
`llmgateway` attachment. It reads usage from `/v1/key` and model membership from
`/v1/models`. `LLMGATEWAY_API_KEY` is required for both requests.

Set `billingCycleAnchor` in the `llmgateway` provider entry. Use an ISO-8601 UTC
timestamp for a known monthly renewal, or a `$ENV_VAR` reference to that value.
The source uses this anchor to calculate the monthly window. If the account
has a premium pool, the source reports a separate `premium-weekly` limit.

### Built-in OpenAI account quota source

`extensions/quota-providers/impls/openai-quota.ts` reads shared Codex account
usage from `https://chatgpt.com/backend-api/wham/usage`. This endpoint is
undocumented. The source reads `rate_limit.primary_window` and
`rate_limit.secondary_window` when present. It does not read app-specific
usage, additional model-specific pools, or API-key billing.
It does not require the Codex CLI or register a provider.

Set an API-dollar budget for every reported window under `openai`:

```json
{
  "providers": {
    "openai": {
      "windowBudgets": {
        "604800": 100
      }
    }
  }
}
```

Each `windowBudgets` key is a window length in seconds. For example, `604800`
is one week and `18000` is five hours. Usage polling fails if a reported window
has no budget. For a soft cap to take effect, set `lookaheadHours` below the
window length in hours.

Budgets represent API-dollar equivalents, not charges. The source multiplies
each window's reported usage percentage by its configured budget. Between
polls, the quota ledger adds pi's estimated API-dollar cost. Those estimates
can differ from OpenAI's subscription metering and reconcile at the next poll.
The account meter includes usage outside the current Pi app. It is not a
universal meter for every OpenAI product. Existing app-specific cache data
remains visible until a successful poll replaces it. After updating, reload
Pi and allow `maxPollSeconds` to elapse before checking `/quota` again.

The source does not read the normal `openai` login or its `clientId`.
It reads a separate `openai-codex` OAuth credential from
`<agentDir>/quota-credentials/openai-codex/auth.json` and refreshes it when
needed. Set `credentialPath` to use a different auth file; a leading `~/` is
expanded. Sign in to the ChatGPT account and workspace whose quota you want
to track. If the model provider uses ChatGPT OAuth, use the same account and
workspace for both logins. Keep the credential file private and writable by
the Pi user. To sign in or reconnect without changing your normal Pi model
list, use an isolated agent directory:

```sh
PI_CODING_AGENT_DIR="$HOME/.pi/agent/quota-credentials/openai-codex" pi auth login openai-codex
```

If your agent directory differs from `~/.pi/agent`, replace the path above.
For a headless machine, add `--no-browser` and complete device login in a
private interactive terminal. Do not share device codes or tokens.

### Built-in GitHub Copilot quota source

Sign in to Pi's `github-copilot` provider, select a Copilot model, and run `/quota`.
No quota config entry is required. You can remove an existing empty
`"github-copilot": {}` entry without changing its policy.

The source uses the saved GitHub Copilot OAuth login and reports calendar-month
AI-credit usage in dollars. It requires token-based AI-credit billing.
It does not support legacy premium-request billing or Enterprise logins.

### Register a quota source

In your Pi package's `package.json`, map a provider ID to a quota source:

```json
{
  "pi": {
    "quotaProviders": {
      "my-provider": "./quota/my-source.ts"
    }
  }
}
```

Install the package with Pi. The source attaches when Pi has a registered
provider with the same ID. Paths are relative to the package root and must stay
inside it. A quota-only package needs no extension, skill, prompt, or theme.
If a package also supplies those resources, at least one must be enabled.
Discovery does not include packages supplied only through `pi -e`.

Pi includes project packages only for trusted projects. A project source
takes precedence over a user source for the same ID. If sources conflict within
one scope, the extension warns and skips the conflicting provider.

A source is a TypeScript or JavaScript module that exports `getUsage`, either
directly or on its default export. See [quota source types](../extensions/quota-providers/lib/types.ts)
for the usage result and settings interface.

## Workspace personas

A workspace persona is declared only by the current working directory's
`AGENTS.md`. The extension does not walk parent directories or subdirectories.
In Pimote, a team declares its persona at the team root. A session started
in a member workspace reads the member’s own declaration.

The file needs `kind: persona` and a non-empty `name`:

```markdown
---
kind: persona
name: release-engineer
icon: ◆
description: Prepare safe production releases.
tools: read, bash, edit
model: provider/release-model:xhigh
skills: debugging, codemap
---

You are the release engineer for this workspace.
```

Supported front matter fields:

- `kind: persona` enables the declaration. Any other value leaves the file as
  ordinary project context.
- `name` is required.
- `icon` is optional flat text for subagent presentation. It must not contain markup.
- `description` is optional.
- `tools` is a comma-separated allowlist.
- `model` is a tier name or concrete model ID. It can carry a thinking suffix.
- `skills` is a comma-separated skill allowlist.
- The Markdown body becomes the persona preamble.

The body replaces pi's default identity — the persona IS the personality.
The mechanism is a self-healing host patch: at extension activation,
persona-workspaces rewrites the host's prompt builders to accept
`sections.preamble` as an override of the default identity sentence. It
patches both the unbundled SDK module and the minified CLI bundle when both
are present (an explicit `--system-prompt` still outranks it). On a patched
host the body is
the preamble — pi's first slot — with pi's own tool declarations, rules,
docs, project context, skills, and working directory untouched below it, and
a body edit records as a small preamble-only delta. The running process keeps
its in-memory module, so the patch activates from the next session start; the
extension notifies once. On an unpatched or incompatible host the persona
stacks as a plain `<persona>` custom section on top of pi's preamble until
the patch activates. Ancestor `AGENTS.md` files still load as project
context; only the persona file itself is dropped from context so its body
does not appear twice. `AGENTS.<model>.md` overlays are separate files and
keep applying. Other package prompt contributions (subagent definitions,
model overlays) ride as tagged sections, so extension load order does not
matter.

The workspace persona wins wholesale over a spawned persona. Fields do not
merge. An explicit launch `--system-prompt` wins over the ambient persona.
The declaration is re-applied when a session starts, resumes, reloads, or
forks. Keep front matter flat: this parser does not support nested YAML,
inline comments, or escape decoding.

## Model prompt overlays

Model overlays are Markdown files named `AGENTS.<something>.md`. They can live
in the global agent directory or in trusted project ancestor directories:

```markdown
---
models:
  - anthropic/claude-*
  - provider/special-model
---

Use the repository's review checklist for this model.
```

`models` is required and must be a non-empty string or string array. Values are
simple `*` globs matched against the active model ID. A pattern-matching file
without front matter is not an overlay and is ignored silently. The body is
added to the system prompt as a `model-overlays` section when a pattern matches.

The global agent directory always participates. Project ancestors participate
only when pi marks the project trusted. Overlays apply from broad to narrow,
with nearer roots taking precedence through ordering. Malformed overlays produce
one warning per diagnostic and are skipped.

## Subagent definitions

A subagent definition is a Markdown file with flat front matter. The required
fields are `name` and `description`:

```markdown
---
name: scout
icon: ⌕
description: Read-only codebase search agent.
tools: read, bash
model: cheap
skills: codemap
---

You investigate the repository and report relevant files.
```

Optional fields are `icon`, `invocation`, `tools`, `model`, and `skills`.
`icon` is flat text for persona presentation and must not contain markup. Set
`invocation: explicit` for a persona that requires an explicit user request for
its narrow specialty or audit. The orchestrator must not select an explicitly
marked persona for a generic task that only resembles its scope. Each list is
comma-separated. The body is the specialist system prompt.

Definitions can come from:

- `~/.pi/agent/agents/` (user definitions)
- the nearest `<project>/.pi/agents/` (project definitions)
- package resources declared by `pi.agents`

More-local definitions with the same `name` replace less-local definitions.
This package contributes `agents/scout.md`, `agents/comment-sicko.md`,
`agents/spaghetti-sicko.md`, `agents/test-sicko.md`, and
`agents/documentation-sicko.md`. The four sicko personas are explicitly
requested auditors, not general-purpose reviewers.

## Team boards

Each parent and its direct children share one persistent, ordered board.
An agent's `local` board belongs to its parent; its `downstream` board
belongs to the agent itself. Specify `board` on reads and posts if both are
available. Otherwise it defaults to the only board. Posts never cross teams.

- `subagent`, `fork`, and `resurrect` publish each assignment to the downstream
  board. Task text is visible to the team but does not trigger mentions.
- `board_post({board: "downstream", message: "@api Is the schema ready?"})`
  returns the board and the new post, including its sequence, author, message,
  and mentions. Messages take 1–8,000 characters of nonblank text.
- `board_read({board: "local", limit: 10})` returns the board, members,
  latest sequence, and newest page of posts in ascending sequence order.
  `limit` defaults to 30 (1–100). When `truncated`, pass `nextBefore` as
  `before` to read the preceding page.

Everyone on the board can read every post. Only mentions wake agents:
`@name` targets a child by ID, `@parent` the board owner, and `@all` the team,
excluding the author. Put a mention at the start or after whitespace. Unknown
mentions reject the whole post; use `\@` for a literal handle. Pimote users
post as `user`, not as a mentionable agent.

Posting does not wait for an answer. The model-only `wait` tool has no timeout:

- `wait({})` pauses until the next mention on either board or a child notice.
  The notice follows the tool result. A leaf can wait for a teammate this way.
- `wait({ agents: ["api", "tests"] })` collects results from those children.
- `wait({ agents: "all" })` collects results from every current direct child,
  including children that already finished. Later spawns do not join this wait.

A mention interrupts any wait. A child result is delivered through the wait
that collects it or as an idle notice, not posted to the board. When interrupted,
keep partial results and wait again only for outstanding children.

If the last active descendant starts waiting, the nearest already-waiting
coordinator checks for a possible deadlock. An open wait considers the whole
subtree. A directed wait considers only the outstanding children's subtrees,
so unrelated work cannot mask a stall. If the selected agents need outside
help, mention the right teammate or use `wait({})` to wait more broadly.
A non-root coordinator can wait for upstream help even with no active
descendants. The root can collect completed results or a user-held answer,
but it cannot wait for agent activity when nobody is working.

Child and workspace persona allowlists exclude `ask_user` and include
`board_read`, `board_post`, and `wait` automatically. Legacy `send`, `respond`,
`board_wait`, and `await_agents` entries are ignored.

## Web tools

`web_search` requires `BRAVE_API_KEY`:

```sh
export BRAVE_API_KEY="..."
```

`web_search` accepts `query`, optional `count` (1–20), and optional
`freshness` (`pd`, `pw`, `pm`, `py`, or a date range). `web_fetch` accepts up
to eight URLs and supports `format`, `maxCharacters`, `offset`, and `findText`.
These are tool-call parameters, not extension config files.

Fetched pages are cached under `<agentDir>/web-tools/cache/`, where
`<agentDir>` is `PI_CODING_AGENT_DIR` or `~/.pi/agent`. The cache uses a
24-hour TTL and keeps at most 1,000 entries. Search results use an in-memory
five-minute, 100-entry cache.

## SSH tools

Call `ssh_open` with a `target` and optional `cwd`, for example
`{"target":"ops@server","cwd":"/etc"}`. The target can also be an OpenSSH
config alias. The base directory defaults to the remote login directory.
The extension requires a Unix OpenSSH client, verified host keys,
non-interactive credentials, and Bash 4.4 or later on the remote host.
It does not install or run Pi there.

By default, the SSH tools find `bash` on the remote `PATH`. To use a specific
executable for both shell commands and file operations, pass its absolute
remote path as `bashPath`, for example
`{"target":"mac","bashPath":"/opt/homebrew/bin/bash"}`. OpenSSH's
`RemoteCommand` does not select the executable for these tools.

Use `tool_search` to load `ssh_bash`, `ssh_read`, `ssh_edit`, `ssh_write`,
and `ssh_close`, or call them from codemode. Await each call before making
the next. Pi's built-in tools and user Bash commands still run locally.

`ssh_bash` preserves `cd` and exported variables between calls. It does not
accept interactive input. The file tools use the original base directory
for relative paths and the remote home for `~`. They work on regular files
and `/dev/null`.

Close the connection before opening another target. The connection does
not survive a session switch or reload. A Bash timeout, abort, or output
above 64 MiB closes it. The Bash timeout defaults to 120 seconds and
accepts up to 3600 seconds. Image reads and edits buffer up to 64 MiB.
Closing the connection does not guarantee that detached remote jobs stop.

## Extensions with no external configuration

These extensions are configured through their commands or tool calls rather
than files:

- `subagents`: use `subagent`, `fork`, `wait`, `interrupt`, `resurrect`,
  and related tools. See [Team boards](#team-boards) for coordination.
  Child sessions bind extensions in print mode without a UI context, so
  `ctx.hasUI` is false and Pi supplies no-op UI methods. Children load Pi's
  `builtin:codemode`, `builtin:tool-search`, and `builtin:mcp` extensions.
  Pi's extension replacement and disable rules apply. MCP servers come from
  extension registrations and the usual user and trusted-project configuration.
  Persona and fork tool policies remain in effect. Child tool policies allow
  `model-only` tools unless a separate policy excludes them. In Pimote, one provider per root supplies
  the hierarchy, controls, and views that borrow existing child sessions.
  Opening, closing, or reconnecting a view does not affect `wait`.
  When Pimote supplies a local Bash factory, each child gets its own default
  browser in the root’s browser namespace. Use `agent-browser session list` to
  find another agent’s browser and `--session <name>` to share it explicitly.
  Use the child's Hold control to keep its result from the parent. The hold
  survives a restart. Release it to deliver the result. A hold cannot withdraw a
  result already offered to Pi. Holds do not block board posts or mentions.

  Pending results also survive a restart. Delivery commits when a notice or
  successful `wait` result reaches the parent's transcript branch.
  Restore keeps each child's result order, not an order across children. A
  teardown report can preview nested results without delivering them to their
  original parents. If a direct teardown report does not reach the transcript
  before restart, the owning parent receives its pending results as a notice.

  Subagent usage requires Pi 1.8.0 or later. Pi adds child and descendant
  usage to the parent’s footer and `/session` totals after model responses.
  Teardown does not add a second charge. Resume does not replay past usage.
  Pimote shows the same session totals for subagents, even when their views
  are closed. Totals retain usage from descendants that have been removed.
  Subagent status and teardown reports still use manager accounting.
  Provider quota accounting stays separate.

  Pimote displays cards from native Pi tool calls, results, and custom messages.
  Live and saved transcripts use the same presenters. The presenters read
  older saved cards without rewriting session files. The TUI dashboard and
  idle-reap activity response remain available.
- `worktree`: use `/worktree` with `create`, `resume`, or `cleanup` arguments.
  This standalone command manages Git worktrees independently of Pimote task
  workspaces.
- `session-name`: call `set_session_name` with just `name` for an unnamed session.
  `oldName` defaults to `""` and must match the current name to rename or clear
  a session. A mismatch fails without revealing the current name, so a manual
  rename stands. Names are trimmed, line breaks become spaces, and names are
  limited to 200 characters. The tool requires a UI context.
- `print-prompt`: use `/sysprompt` to inspect the last rendered system prompt.
- `ask-user`: root sessions with a UI context use `ask_user`. In Pimote, choose an answer,
  add a note to a choice, or select **Other…** to write your own. In shared chats,
  Pimote servers that support vote collection wait for the chat to go idle before
  closing the vote. The agent gets the vote counts and each voter’s notes.
  Solo answers and older bridges work as before.
- `user-edit`: use `user_edit` to open the built-in editor. The tool requires a UI context.
- `new-prompt`: use `/nprompt <name>` to create or edit `.pi/prompts/<name>.md` in the built-in editor. New files open with a compact scaffold that demonstrates prompt-template front matter and argument substitutions. Save, then run `/reload` to load the template as `/<name>`.

## Downstream code customization

To change behavior beyond these files, fork or clone the package and edit the
raw TypeScript in `extensions/`. The package manifest registers extension
resources through `package.json`:

```json
{
  "pi": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"],
    "agents": ["./agents"]
  }
}
```

Use the extension's entry point (`extensions/<name>/index.ts`) and its colocated
tests as the contract. Add dependencies with the package manager. Do not add a
build step: pi loads these `.ts` files directly.

For pi extension APIs, lifecycle events, custom tools, and package installation,
read pi's upstream documentation. This document describes only the additional
configuration and behavior supplied by `my-pi`.
