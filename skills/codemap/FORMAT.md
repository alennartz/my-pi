# Codemap

## Overview

[1-3 sentences: what the system is, what it does, what it's built with.]

### Module Dependency Graph
​```mermaid
graph LR
  ModuleA --> ModuleB
  ModuleA --> ModuleC
  ModuleC --> ModuleD
​```

### Key Flows

[1-2 primary data or control flows through the system. Pick the flows that best illustrate how the modules interact at runtime.]

​```mermaid
sequenceDiagram
  participant A as ModuleA
  participant B as ModuleB
  participant C as ModuleC
  A->>B: request
  B->>C: process
  C-->>B: result
  B-->>A: response
​```

## Modules

### [Module Name]

[One-line purpose.]

**Responsibilities:** [comma-separated list of key concepts this module owns]

**Dependencies:** [module names with brief reason, or "none"]

**Files:**
- `src/module-name/**`
- `src/shared/relevant-file.ts`