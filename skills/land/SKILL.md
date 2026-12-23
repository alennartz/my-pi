---
name: land
description: trigger if the user says to `land` the work
---

Workflow for merging already completed changes on origin.

## Steps

1. **Orientation:** Check the current HEAD, create a branch if on the default or detached
1. **Clean up:** Delete any local md files that were just planning documents or research spikes or handoffs related to the work we are about to merge.
2. **Open the PR:** Rebase onto the latest default branch and open a real PR (not a draft) with a short problem/fix summary. Attach screenshots when they help and you have a way to upload them. Set the PR to auto complete if supported.
3. **Babysit:** Once the PR is filed, `babysit` it until it's ready and clean.
4. **Merge:** Actually perform the merge on the user's behalf if auto complete was not available
4. **Local reset:** If you are in the main worktree, checkout the default branch, pull from origin, and 