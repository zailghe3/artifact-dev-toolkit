# Review Advisor evidence and proposals

## Investigate

Use the Advisor shortcut or a Conversation configured with the authorised read tools. The Advisor starter uses a read-only Agent and Workflow. It returns an answer and can attach recommendations or generate proposals when the request calls for a reviewable change.

- Compare cohorts with `adt_execution_metrics`. Set the Workflow or Agent revision, provider, model, time window and other applicable filters. A second cohort uses the `compare` argument. Model filters reflect journaled provider evidence or the effective frozen settings, including per-node overrides. Interpret rates and usage with their sample sizes and coverage.
- Search reviewed knowledge with `adt_advisor_knowledge_search`. Results identify the current Git revision, retrieval mode and known applicability. Inspect superseded, conflicting or stale findings in context.
- Cite the evidence handles returned by authorised tools. The shared response renderer resolves citations from the producing Agent activation's recorded tool results. Unverifiable citations are labelled. A cited source supports the recommendation as evidence of its recorded observation.
- To reuse a recommendation in a later message, use the existing response quote control. Review the selected passage before sending it.

## Author proposal blocks

Both proposal blocks take one upstream output and preserve the text. Enable the blocks on the Workflow that should generate proposals. A completed Run makes the exact generated output and saved proposal revisions available for review.

| Block | Version 1 output |
| --- | --- |
| Improvement Proposal | An object with `version: 1` and an `improvementProposals` array |
| Artifact Proposal | An object with `version: 1` and an `artifactProposals` array |
| Display Output | Select structured `recommendations` to show `version: 1`, `kind: "recommendations"`, `answer` and the `recommendations` array. The same output can contain both proposal arrays |

An empty proposal array is valid. The saved Artifact schema covers prompt, snippet, template and app-idea Markdown. Set the expected file revision for an update, and use `null` for a new Artifact. See the [Workflow authoring guide](workflow-interactions.md) and [Artifact repository contract](external-artifact-repository-contract.md).

## Review and implement

1. Open the proposal from the response or **Advisor → Improvements**. Review the origin and citations, edit the draft if needed, then accept the exact revision.
2. For an Artifact proposal, inspect the current file and proposed changes. Use **Publish accepted Artifact** to authorise the Git write. Publication requires the approved file revision to match the current file. If publication becomes uncertain, use **Check Git publication** to compare the accepted content with the current Git revision.
3. For an Agent or Workflow replacement, compare the complete accepted definition with current Git. **Publish accepted definition** validates and writes against the expected revision. **Reconcile definition publication** reads Git to report matching content, unchanged baseline, conflict or unavailable evidence. A match records observed content with unconfirmed authorship. Use **Prepare a new reviewed definition revision** when another write is appropriate, then accept that revision before publishing.
4. For code, select an implementation Workflow with a managed Codex Runner Agent and one `Publish GitHub PR` block targeting that Agent. Guided attempts require Runner release 22 or later. Review the approved repository and base revision before authorising the initial Run. If the base moved, use **Prepare review of the current base revision** and accept the new revision. The previous decision and attempts stay available in history.
5. Inspect the current definition revision or managed pull request. Record manual findings or launch a read-only verification Workflow with one Agent. The Run receives the approved criteria, exact Git revision and bounded observed evidence. Review its generated findings and supporting references, then accept them while the evidence is current. Deployment and behavioural improvement require their own evidence.
6. For a failed criterion, check current revision evidence and use **Prepare correction for this pull request**. Review the continuation brief and authorise a separate Run against the open, reviewed PR. A changed head requires new findings. If continuation is unavailable, explicitly choose a replacement attempt. A replacement uses the approved managed base and creates a separate implementation branch. Use **Review findings as knowledge** to create a draft while the reviewed evidence is current.

## Authority and recovery

- Git owns definitions, Artifacts and published knowledge. Runtime owns generated proposals, revisions, execution links, publication state and verification records.
- Proposal generation records operational data with the committed Run. Acceptance freezes the approved revision. Git writes and Codex execution use separate, currently authorised actions.
- Each managed implementation attempt has a stable request identity. ADT reports execution progress, PR state and criterion results separately.
- Verification records show their observation time, checks, changed-file coverage and criterion evidence. **Check current revision** identifies matching, outdated or unavailable evidence. Older records remain available for inspection. A Run completion, passing tests, merge, deployment and observed behaviour are separate outcomes.
- Git supersession relationships keep older entries available for explicit historical retrieval. Current search and newly frozen Workflow context omit superseded or ambiguous entries. Exact ID matches precede revision applicability and relevance. Overlap review includes a same-ID entry even after a title change. [PostgreSQL operations](runtime-postgresql.md#enable-semantic-knowledge-search)

## Example Workflows

- [Evidence review](../test-fixtures/advisor-workflows/evidence-review.workflow.json) displays structured recommendations and opens an improvement for review.
- [Reusable Artifact](../test-fixtures/advisor-workflows/reusable-artifact.workflow.json) records a complete generated Artifact for separate review and publication.
- [Managed implementation](../test-fixtures/advisor-workflows/managed-implementation.workflow.json) uses the approved brief in a standard Workflow with a configured Codex Runner Agent and publishes a draft pull request through the existing managed publication block.
- [Advisor verification Workflow](../test-fixtures/advisor-workflows/advisor-verification.workflow.json) runs a single read-only [verification Agent](../test-fixtures/advisor-workflows/verification-agent.agent.json). Set the Agent’s Connection to an enabled evidence-capable Connection in your repository. Select the Workflow when launching verification from an inspected implementation.
- To reuse a prior investigation, compare current execution metadata with the published finding's Agent or Workflow revision before recommending another change.

## Freeze published knowledge at admission

The Workflow editor accepts an optional published knowledge query. Runtime resolves that authored query once for each admitted Run. The Run records the exact selected excerpts, Git revisions, retrieval mode and omissions. A later Git edit or Runtime restart leaves the admitted context intact. The Run details show the selected excerpts as untrusted reference material.
