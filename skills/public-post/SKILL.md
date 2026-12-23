---
name: public-post
description: Use whenever posting on the user's behalf in any public platform
---

**The reading of this skill does not constitute permission to post anywhere on the user's behalf, the user or another skill must have said so directly**


# Posting

Prefix every agent-authored message left on the user's behalf with this
note callout:

```md
> [!NOTE]
> 🤖 **<model> responding on behalf of <user>**
```

Use the human-readable name of the model that wrote the comment, as reported by the harness, runtime info, or model catalog, and the user's name or login.
Treat models reported by the harness as public by default; do not omit or replace a known model name because it is newer than your training cutoff or unfamiliar.

Before posting, check the entire comment, including quoted text and attachments, for secrets and private details.

Keep the attribution inside the note and the actual reply outside it. The context line must start with the robot emoji. Do not add a horizontal rule, Setext underline, heading, signature footer, or a second attribution.


## PR Comments

This section applies if posting with respect to a PR:

Apply this format to top-level PR comments, inline review comments, replies to bots or reviewers, and written explanations used before resolving or dismissing feedback. Do not add it to PR descriptions, commit messages, or text the user explicitly asked to post verbatim without attribution.

Write the comment itself in a direct style:

- Lead with the conclusion.
- Cite the relevant code, behavior, check, or reproduction.
- Keep it concise and avoid filler, canned thanks, or status narration.
- Distinguish verified facts from judgment.
