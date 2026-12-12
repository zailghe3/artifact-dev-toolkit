# ADT development workflow

1. Agree product objectives, requirements, and scope with ChatGPT.
2. Give Codex one comprehensive implementation prompt or explicitly identify the GitHub issue to implement.
3. Codex checks current `main` and repository contracts, then designs, implements, tests, and updates the relevant specifications.
4. Codex opens one implementation PR for review and reports the changes, validation and unresolved limits.

Keep related capabilities and cross-component invariants together in a coherent scope. Agree the user problem, intended behaviour, experience, architecture and security constraints, material exclusions, and observable acceptance criteria. Historical feature records under `requests/features/` and existing GitHub issues remain available as evidence. Advisor proposals retain their independent review, implementation and verification lifecycle.

## Implementation and review

Follow the [repository instructions](../AGENTS.md#mandatory-skill-usage), relevant specifications and [architecture map](../ARCHITECTURE.md). Apply `$implementation-strategy` before cross-boundary implementation and `$code-change-verification` for executable changes.

Before final verification, apply [`$spec-sync`](../.agents/skills/spec-sync/SKILL.md) whenever repository documentation or instructions change or implementation may affect a durable documented contract. Scale the review to the change.

PRs describe the scope, user-facing behavior, material design decisions and validation for the final head. Include the exact closing reference and any Feature ID required by the supplied issue when implementing that issue.

## Validation and CI/CD

- Use the repository-declared toolchain and canonical scripts rather than duplicating version details here.
- One fail-closed change-impact policy selects the verification and production operations relevant to the changed paths; unclassified paths must be classified before the lifecycle can proceed.
- Pull-request workflows validate affected components with read-only repository permissions and never receive production credentials.
- PR-built Worker or container artifacts are verification artifacts only. Production artifacts are rebuilt and smoke-tested from the exact immutable merged source by trusted `main` workflows rather than promoted from PR CI.
- Sensitive CI/CD, dependency, authentication, credential, migration, persistence, and mutation-related changes require the repository's trusted review path. Safe eligible pull requests may use the separate trusted auto-merge path, which rechecks the validated head and eligibility at the mutation boundary.
- Worker deployment, D1 migration application, ADT Runtime publication, and Codex Runner publication are independently selected production effects. Cross-component ordering is added only where a shared production contract requires it, such as the Runner release metadata consumed by both the Worker and Runner image.
- Post-merge verification is component-aware: shared control-plane gates run only when required, while Runtime and Runner publishers retest, rebuild, and smoke their exact merged component source before publication.
- Production operations are freshness-aware. An immutable target may continue when later commits do not supersede that same component, but a newer relevant input or an unclassified intervening path prevents stale publication or deployment.
- Documentation, specifications, repo-local Skills, and historical records may be classified as non-deployable.

The workflow files, classifier, scripts, and tests are authoritative for exact path rules, check names, permissions, production hand-offs, freshness evaluation, and recovery mechanics.

## Recovery

- Failed PR validation: fix the branch and rerun through a new push.
- Package-lock drift: use the repository's trusted package-lock repair process rather than hand-editing the lockfile.
- Failed automatic production work: use the relevant trusted recovery workflow. Manual Cloudflare recovery may intentionally resolve an operator-selected historical ref to an immutable commit rather than applying the normal current-main freshness restriction.

## Related documentation

- [ChatGPT collaboration context](templates/adt-collaboration-context.md)
- [Issue-specific execution requirements](../.github/ISSUE_TEMPLATE/shared/codex-execution-contract.md)
- [Dependency and toolchain policy](dependency-toolchain-maintenance.md)
