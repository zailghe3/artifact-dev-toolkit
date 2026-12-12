---
name: spec-sync
description: Keep ADT repository documentation aligned, owned, concise, and durable. Use whenever repository documentation is added, modified, or removed, or implementation may change a durable documented contract.
---

# Documentation synchronization

Use for every documentation change and before final verification when implementation may affect documented behaviour or boundaries.

## Procedure

1. Read the final diff, every changed documentation file, applicable documentation instructions, and the highest-level document that owns each affected domain.
2. Classify each changed document before editing: architecture, product specification, external contract/reference, user/operator guide, or historical/design record. Match its detail to that role.
3. Reconcile ownership. Keep each durable fact in its highest-level owner and link from lower-level documents instead of restating it. Check `ARCHITECTURE.md` invariants. If implementation conflicts with an invariant and the task does not explicitly authorise that architecture change, flag the conflict and ask before changing the invariant.
4. Keep only appropriate detail. Architecture contains boundaries and invariants; specs contain stable observable behaviour; contracts/references may contain exact externally meaningful values; user/operator guides contain information needed to perform supported actions. Leave internal algorithms, acceptance-test cases, PR/release history, transient rollout steps, and source-owned mechanics out of current-state docs.
5. Prefer replacement, deletion, and consolidation over appending. Translate implementation acceptance criteria into the smallest durable contract they establish. Move worthwhile incident, migration, rollout, or design history to a clearly marked historical/design record.
6. Review the final documentation diff for code alignment, ownership, duplication, stability, and unnecessary growth. If a mature current-state document grows materially, reread the whole affected section and consolidate before completion.

Link to authoritative source, configuration, contracts, or operational documentation instead of duplicating their mechanics.
