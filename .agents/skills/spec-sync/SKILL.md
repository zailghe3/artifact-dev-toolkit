---
name: spec-sync
description: Use whenever repository documentation or instructions are added, changed or removed, or implementation may affect a durable documented contract.
---

# Documentation synchronization

Apply before final verification. Classify files by purpose. Exclude Artifact content, prompts, fixtures, vendored Markdown and other repository data unless they serve as documentation or instructions.

1. Review the diff and applicable instructions. Scale checks to the affected contracts. Local checks suffice for trivial wording or formatting.
2. Choose each fact's authoritative owner. `ARCHITECTURE.md` owns system boundaries and invariants. Specs describe stable behaviour. Contracts and references give exact formats and values. User and operator guides explain actions. Repository instructions and Skills define procedures. Examples and templates demonstrate use. Historical and design records preserve rationale and past transitions.
3. Check affected architectural decisions. Flag contradictions and ask for direction unless the task explicitly authorises revising the decision. Update the invariant with any authorised change.
4. Compare documentation with implementation both ways. Restore missing durable behaviour and correct inaccurate claims. Distil acceptance criteria and test evidence into the smallest durable contract. Keep exact details where externally required or needed to operate the system.
5. Prefer replacement, deletion, consolidation and links to the owner over duplication. Preserve observable behaviour, security guarantees, authority boundaries and supported limitations. Leave internal mechanics to source, tests, configuration and CI.
6. Review the final diff for coverage, correctness and duplication. Consolidate substantial growth in mature sections. Verify links and anchors, including inbound references when files or headings change.
