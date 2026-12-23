---
name: domain-modeling
description: Use when the user wants to pin down terminology, when terms in a design conversation are fuzzy, conflicting, or overloaded. Use before modifying `glossary.md`
---

# Domain Modeling

Actively build and sharpen the project's domain language as you design. This is the *active* discipline — challenging terms, inventing edge-case scenarios, and writing the glossary down the moment a term crystallises. (Merely *reading* `glossary.md` for vocabulary is not this skill — that's a one-line habit any skill can do. This skill is for when you're changing the language, not just consuming it.)

The payoff compounds: a shared language means one word where twenty would do, consistent names in code and docs, and an agent that navigates the project by its real concepts.

## The artifact

`glossary.md` at the repo root, adjacent to `codemap.md`. It is a glossary and nothing else — canonical terms, tight definitions, rejected synonyms, term relationships. Format: [FORMAT.md](FORMAT.md).

Create it lazily — only when the first term is resolved. When you create it, also add a reference line to the project's `AGENTS.md`, alongside its codemap reference:

```markdown
- [glossary.md](./glossary.md) The project's domain language, always consistently use its terms in code, docs, and conversation.
```

## During the session

- **Challenge:** When the user uses a term that conflicts with the existing language in `glossary.md`, call it out immediately.
- **Sharpen:** When the user uses vague or overloaded terms, propose a precise canonical term.
- **Discuss:** When domain relationships are being discussed, stress-test them with specific scenarios. Invent scenarios that probe edge cases and force the user to be precise about the boundaries between concepts.
- **Cross-reference:** When the user states how something works, check whether the code agrees. If you find a contradiction, surface it.
- **Update:** When a term is resolved, update `glossary.md` right there. Don't batch these up — capture them as they happen.

## Bootstrapping an existing repo

When a repo predates its glossary, the latent language already lives in the code — harvest it, don't invent it. But never bulk-extract: a mechanical dump of identifiers produces exactly the sediment the format rules forbid.

1. **Harvest candidates.** Scan the code and docs for the project's recurring concepts: core type and module names, terms in README and docs, words with multiple names for the same thing, names whose meaning surprised you. Collect candidate terms — project-specific concepts only, not general programming vocabulary.
2. **Explore one term at a time.** For each candidate, propose a canonical name, a one-to-two-sentence definition, and the synonyms to avoid — then let the user rule. Where the code itself disagrees on a name, surface the conflict and let the user pick the winner.
3. **Write as you go.** Each ruled term goes into `glossary.md` immediately, following [FORMAT.md](FORMAT.md).

Done when every candidate is ruled in, ruled out, or explicitly parked as a flagged ambiguity.
