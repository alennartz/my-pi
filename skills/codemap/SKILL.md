---
name: codemap
description: Use before modifying or creating `codemap.md`
---

`codemap.md` is a compact, information-dense guide that maps the system's logical modules to their files. It is the index agents used to get situated before they begin. Codemaps should be compact over comprehensive, prefer fewer broader modules, and cover all relevant code files without forcing itself to include docs, config or ci.

## Creating

Use for initial creation or if user asks to fully rebuild it.

1. **Survey the codebase.** Read the project's entry points, directory structure, config files, and key source files. Compute the number of files of various types. The goal is not to read every file exhaustively
2. **Identify modules.** A module is a logical unit of responsibility — tightly coupled inside, loosely coupled to other modules. Look for:
   - Directory boundaries that align with a single responsibility
   - Groups of files that work together on one concern
   - Clear API surfaces or interfaces between parts of the system
   - A module may be a single file, a directory, or span multiple directories — follow the logic, not the filesystem
   - Rarely, a single file may contain code serving multiple modules. Flag these in both modules' file lists rather than forcing a false assignment
3. **Write `codemap.md`.** Follow the [Artifact Format](FORMAT.md) exactly. Place it at the repo root.
4. **Link** Make sure the project `AGENTS.md` references the codemap in its important files section:
  
```markdown
## Important Files
- [codemap.md](./codemap.md) Repo Index, always read before touching or exploring code.
```

## Modifying

Refresh an existing codemap after significant changes.

1. First, read `codemap.md`.
2. **Take Stock, do you really need to make a change?**
  If your changes do not invalidate the codemap there is nothing to udpate, that is fine. only missing module, new files not already covered by the existing glob patterns or the presence of false information in the current codemap justify actually updating the file.
3. **Make changes** upate the portions of the codmap which are inaccurate or missing. Delete any obsolete sections.


## Rules
- **Files** — glob patterns. Apply the **glob-first invariant**: use the broadest safe glob that matches only files owned by the module; prefer one directory or subtree glob over a list of individual files.
- **Every code file should be covered by at least one module's globs.** If a source file doesn't fit anywhere, that's a signal you're missing a module or a module's scope is too narrow. Non-code files (docs, config, CI, etc.) don't need to be forced into a module. Rarely, a file may legitimately belong to multiple modules.
