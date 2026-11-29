# Review Advisor evidence and proposals

## Investigate

Use the Advisor shortcut or a Conversation configured with the authorised read tools. The Advisor starter uses a read-only Agent and Workflow. It returns an answer and can attach recommendations or generate proposals when the request calls for a reviewable change.

- Compare cohorts with `adt_execution_metrics`. Set the Workflow or Agent revision, provider, model, time window and other applicable filters. A second cohort uses the `compare` argument. Interpret rates with their sample sizes and coverage. Recorded usage can be partial. Cost is unavailable unless pricing and usage are established.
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
3. For an Agent or Workflow improvement with a complete replacement definition, compare it with the current Git definition. Use **Publish accepted definition** to validate and write against the observed revision. For a textual improvement brief, use the definition editor to prepare the change.
4. For a code improvement, review the full implementation brief and provide a managed implementation Workflow. The approved repository and baseline must match the selected workflow's authorised managed repository. Launching the Run is a separate action. Configure managed pull-request publication on the implementation Workflow when its result should be reviewed through a pull request.
5. Inspect the current definition revision or the pull request head and its check results. Record a finding and outcome for each accepted criterion. Review the new revision when the definition or PR head changes.
6. Include outstanding findings in a correction brief for a separate authorised attempt, or turn reviewed findings into a knowledge draft. Publish that knowledge through the usual human review process.

## Authority and recovery

- Git owns definitions, Artifacts and published knowledge. Runtime owns generated proposals, revisions, execution links, publication state and verification records.
- Proposal generation records operational data with the committed Run. Acceptance freezes the approved revision. Git writes and Codex execution use separate, currently authorised actions.
- Each managed implementation attempt has a stable request identity. ADT reports execution progress, PR state and criterion results separately.
- A verification records the exact Git head and observed check evidence. A green check, merge, deployment and observed behaviour are separate outcomes.
- The knowledge index is derived from published Git entries. Indexing uses bounded batches and exact similarity on compatible embeddings. Stable entry IDs deduplicate chunks. Exact ID matches rank first, followed by lexical relevance and cosine similarity with deterministic tie breaking. [PostgreSQL operations](runtime-postgresql.md#enable-semantic-knowledge-search)

## Example Workflows

- [Evidence review](../test-fixtures/advisor-workflows/evidence-review.workflow.json) displays structured recommendations and opens an improvement for review.
- [Reusable Artifact](../test-fixtures/advisor-workflows/reusable-artifact.workflow.json) records a complete generated Artifact for separate review and publication.
- [Managed implementation](../test-fixtures/advisor-workflows/managed-implementation.workflow.json) uses the approved brief in a standard Workflow with a configured Codex Runner Agent and publishes a draft pull request through the existing managed publication block.
- To reuse a prior investigation, compare current execution metadata with the published finding's Agent or Workflow revision before recommending another change.

## Freeze published knowledge at admission

The Workflow editor accepts an optional published knowledge query. Runtime resolves that authored query once for each admitted Run. The Run records the exact selected excerpts, Git revisions, retrieval mode and omissions. A later Git edit or Runtime restart leaves the admitted context intact. The Run details show the selected excerpts as untrusted reference material.
