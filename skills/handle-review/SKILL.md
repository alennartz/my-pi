---
name: handle-review
description: "Use when receiving code review comments and being asked to address them"
---

If comments come from a pr, fixes should be pushed back to the pr as they are implemented.


## Human Comments
Use these guidelines when receving comments from a human

- disregard style & nits
- When a comment challenges the validity of the feature or the architecture of the design, stop and raise this to the user.
- Make the remaining changes being recommended or fix the issues being reported. Keep things simple and minimise risk


## Agent Comments 
Use these guidelines when receving comments from an agent, either local or external.

- disregard style & nits
- Refuse changes that increase complexity of the solution for edge cases or low value
- Refuse changes that would drastically increase the size of the PR
- When a comment challenges the validity of the feature or the architecture of the design, stop and raise this to the user.
- Validate the issues reported are real and if so consider the best simplest and safest fix.

