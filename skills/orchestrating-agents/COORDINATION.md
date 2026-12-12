# Agent Coordination

## Choose the board

A team is one parent and its direct children. They share a persistent, ordered board, including assignments from `subagent`, `fork`, and `resurrect`. Mentions in assignment text don't trigger notifications.

- **Upstream:** your parent, your siblings, and you.
- **Downstream:** you and your direct children.

If you belong to both teams, specify `board` on every read and post. Nothing crosses boards automatically. Relay only what the other team needs.

Use `board_read({board: "upstream"})` to find members and catch up. The newest page comes first, in ascending sequence order. Pass `nextBefore` as `before` for older posts.

## Coordinate by mention

Everyone on the board can read every post. A mention selects whom to wake, not who can read it.

- `board_post({board: "upstream", message: "@api Which type should the client import?"})` asks a sibling. Reply on the same board. Mention the asking agent to wake it; human posts come from `user`.
- Use `@parent` for the board owner, and `@all` only when everyone needs to act. You never wake yourself.
- Mention an idle agent by ID to give it more work. Omit mentions to record context quietly. Unknown handles reject the post; escape literal handles as `\@name`.

Posting returns immediately. Continue independent work. If blocked, ask for a mention when the answer is ready, then call `board_wait({})`. A mention on either board or a child notice can wake you. Check what arrived; a five-minute timeout is neither an answer nor completion. Read the board for missed context before waiting again.

## Collect results

Finish with your final text. It goes to your immediate parent automatically; don't post a second copy.

As parent, collect results from idle notices and use `await_agents` for outstanding children. A queued `<board_post>` mention interrupts the wait. Handle it, then resume waiting for missing results. Don't poll status or count a post as a completed task.
