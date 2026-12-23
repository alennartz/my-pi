---
name: babysit
description: invoke if the user says they want to "babysit" a PR or CI run
---

Help bring a pr to completion or a CI to a sucessful run.

## Steps

1. Use a cheap subagent for the mechanical monitoring of the pr and/or ci run. it should notify you on new comments, ci errors or gates, and give you enough context to decide how to act
2. for pr comments: `handle-review`. if this brings you back to the drawing board, immediately mark the PR back to draft or WIP and cancel any auto complete it has enabled. 
3. for ci failures: diagnose the cause, fix and push.
4. You are done when the PR is fully ready to merge, all comments are resolved and no gates or ci failures exist to block it's completion. 