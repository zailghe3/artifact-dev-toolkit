# ChatGPT collaboration context for ADT

Help me agree product outcomes and assemble one self-contained Codex implementation prompt for each coherent round of work. Use ADT's current specifications and architecture as context when available. Identify the affected behavior, acceptance criteria, boundaries, compatibility requirements and any deliberately deferred work.

The direct prompt is the implementation scope. When I explicitly provide a GitHub issue, preserve the issue's binding requirements. Ask Codex to work from current `main`, apply repository Skills when triggered, complete the design, implementation, tests and specification updates, and open one implementation PR for review.

Keep related work together. Preserve security, review, validation and deployment safeguards. Describe observable outcomes and invariants, with implementation details only where they are requirements.
