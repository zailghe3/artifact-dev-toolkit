---
name: spec-sync
description: Keep ADT documentation and repository instructions accurate, concise and durable. Use for every documentation/instruction change or implementation that may affect a durable documented contract.
---

# Documentation synchronization

Apply before final verification. Documentation includes maintained examples/templates and contributor guidance, not Artifact/prompt data, fixtures or vendored content merely because it uses Markdown.

1. Review the diff, applicable instructions, changed documents and affected contracts. Keep the review proportionate; trivial edits need only local checks.
2. Match detail to document type: architecture owns boundaries/invariants; specs own stable product behaviour; contracts/references own exact externally meaningful formats/values; user/operator guides own actionable guidance; instructions/Skills own concise procedures; examples/templates demonstrate contracts; historical/design records preserve worthwhile rationale.
3. Use the appropriate authoritative owner and link rather than duplicate. Check affected architectural invariants; flag conflicts and ask for direction unless the task explicitly authorises the architecture change.
4. Check code alignment both ways: missing durable implemented contracts and inaccurate documented ones. Translate acceptance criteria into durable behaviour; leave internal algorithms, test evidence, volatile limits, versions and transient rollout steps to source/tests/configuration unless externally contractual or operationally necessary.
5. Replace, delete or consolidate rather than append, without losing durable behaviour, safety guarantees, authority boundaries or meaningful limitations. Move worthwhile historical material out of current-state docs. Keep deterministic procedure mechanics in scripts/CI.
6. Review the final diff for semantic coverage, correctness, ownership, duplication and link/anchor integrity (including inbound references to renamed/removed sections or files). Consolidate materially growing mature sections before completion.

Link to authoritative source, configuration, contracts or operational documentation instead of duplicating mechanics.
