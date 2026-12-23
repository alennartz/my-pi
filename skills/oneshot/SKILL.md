---
name: oneshot
description: trigger if the user says 'oneshot'
---

Complete the task end-to-end until everything has been proven to work.

## Steps
1. **Understand the Scope:** If you haven't already, check for any relevant decision records, keep track of which might get superseeded during implementation based on the context you have so far.
2. **Finish the change:** Create a branch if on the default branch or detached head. 
   - Make the smallest change that solves the goal. 
   - If the change is large use subagents
3. **Prove it:** Verify every change directly. Use the following mechanisms as needed (dont go further down if the earlier ones are sufficient): 
   - Existing automated tests
   - Ad-hoc tests through one off scripts/test code (delete these after)
   - Manual testing through any automation tools you have available.
4. **Subagent Review**: get a frontier model to do a readonly review of the changes. Address the comments. Re-review if change had major flaws (only once)
5. **Document:** Capture any new decision records that meet the bar, superseed any that are no longer true. 
   If change was architectural, update `codemap.md` minimally.
   Check if `glossary.md` needs updates.


## When done

Report to the user the following information in a single clean response. Don't include unecessary detail.

1. What was done
2. list any new dependencies introduced
3. How you know it works
4. Anything still open (only if you failed to oneshot, which is a shame)
