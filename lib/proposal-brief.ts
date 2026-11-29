import type { WorkflowProposal, VerificationResult } from "../adt-runtime/src/advisor-proposal-contract.ts";
import type { ResolvedEvidence } from "../adt-runtime/src/evidence-contract.ts";

export function implementationBrief(
  id: string, revision: number, proposal: Extract<WorkflowProposal, { kind: "improvement-proposal" }>,
  evidence: readonly ResolvedEvidence[], instructions = proposal.implementationBrief ?? "", findings: readonly VerificationResult[] = [],
) {
  const criteria = proposal.acceptanceCriteria.map((criterion, index) => `${index + 1}. ${criterion}`).join("\n");
  const sources = evidence.filter(item => item.status === "verified").map(({ source }) =>
    `- ${source.category}: ${source.label} (${source.kind} ${source.id}${source.revision ? `, revision ${source.revision}` : ""})`).join("\n");
  const corrections = findings.filter(result => result.outcome !== "satisfied").map(result =>
    `- Criterion ${result.criterion} — ${result.outcome}: ${result.findings}`).join("\n");
  return [
    `Implement ADT improvement proposal ${id}, approved revision ${revision}.`,
    `Target: ${proposal.target.kind} ${proposal.target.id}`,
    `Repository: ${proposal.target.repository ?? "select the authorised target"}`,
    `Baseline: ${proposal.target.revision ?? "confirm the exact Git revision before implementation"}`,
    "",
    "Read the repository's AGENTS.md, architecture, current specifications and applicable skills. Confirm the target and baseline before editing. Follow existing tool approval and repository publication controls.",
    "",
    `Problem\n${proposal.problem}`,
    `Required change\n${proposal.proposedChange}`,
    `Expected benefit\n${proposal.expectedBenefit}`,
    `Acceptance criteria\n${criteria}`,
    `Verification\n${proposal.verificationApproach}`,
    ...(proposal.risks.length ? [`Risks\n${proposal.risks.join("\n")}`] : []),
    ...(proposal.dependencies.length ? [`Dependencies\n${proposal.dependencies.join("\n")}`] : []),
    ...(sources ? [`Observed evidence\n${sources}`] : []),
    ...(corrections ? [`Outstanding verification findings\n${corrections}`] : []),
    ...(instructions.trim() ? [`Implementation guidance\n${instructions.trim()}`] : []),
    "Run the relevant tests and report their results against the final reviewed revision. Leave merging, deployment and commissioning to the authorised human actions.",
  ].join("\n\n");
}
