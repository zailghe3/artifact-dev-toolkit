# ADT failure propagation audit

The baseline is main at 1f563acf492066e85cd09812ad47a5205a9cde73. The search covered 524 first-party application, Runtime, Runner, script and workflow files. It found 5,317 candidates in 2,581 original file, function and operation groups.

- The findings report tracks 33 original defects. It records 26 corrected boundaries and seven partially corrected findings. The dispositions name the remaining checks and gaps. [Findings inventory](observability-audit.csv)
- The candidate report classifies 710 sites by the behavior at the candidate boundary. Of these, 34 represent instances of corrected information loss grouped into six routes. The remaining 4,607 candidates still need source and caller review. That count includes possible additional defects and expected control flow. [Candidate inventory](observability-sites.csv)

## Disposition groups

| Group | Sites | Behavior at the boundary |
| --- | ---: | --- |
| E1 | 118 | The original exception reaches the enclosing caller by identity. A caller that remaps it has its own audit site. |
| E2 | 72 | Schema evaluation produces validation evidence. Sites that consume that evidence are tracked separately. |
| E3 | 5 | The literal records normal lifecycle progression or successful completion. |
| E4 | 19 | The primary response or outcome is already established when body or transport resource cleanup begins. |
| E5 | 6 | Unverified authentication and authority checks return a common denial to protect resource existence, replay state, and credentials. |
| E6 | 91 | A named Workflow state or authority precondition blocks the operation. Retry decisions continue to use durable state. |
| E7 | 69 | The original exception reaches the shared HTTP mapper. The mapper owns the safe response projection. |
| E8 | 197 | A predicate reads a specific parser, HTTP, or typed error result. The response and fallback branches are separate candidates. |
| E9 | 51 | Definition repositories carry typed conflict and missing-record evidence into the route mapper. |
| E10 | 23 | Delivery expressions select the exact revision, concurrency settings, or validation steps. |
| E11 | 25 | A literal records replay policy. The accompanying cause is established at the error construction or response site. |
| F1–F6 | 34 | The affected Agent, Workflow, Runner, browser, indexing and credential paths are traced below. |
| U1 | 4,607 | Source and caller review is pending. |

## Reviewed information-loss paths

| Path | First boundary and correction | Verification |
| --- | --- | --- |
| Agent journal, Workflow and Conversation | The terminal Agent outcome previously carried just category and message. The exact attempt now links to its bounded journal evidence. Repository-scoped Workflow and Conversation views can show the Runtime request reference. Advisor projects safe classifications and timing. The report handler uses an internal failure category when unexpected Agent work fails and applies reconciliation to admitted tool calls. | [Agent and Advisor regression tests](../test/error-propagation.test.mjs) |
| Tool execution | The model result and Advisor originally projected different code sets. They now share validated tool codes. A tool can declare a supported error through structured MCP data. The payload remains outside diagnostics. Uncertain calls retain their original admission and reconciliation state. | [Agent lifecycle](../test/agent-tool-lifecycle.test.mjs) and [MCP protocol](../adt-runtime/test/mcp.test.mjs) |
| Cancellation and publication | Cancellation previously reduced an exception to a disposition during aggregation. A scoped durable observation now accompanies that disposition. Publication preserves transport, authority and persistence evidence alongside the disposition. An uncertain managed publication retains the original task claim. | [Cancellation](../test/error-propagation.test.mjs) and [managed publication](../test/managed-publish-no-changes.test.mjs) |
| Runner | Preparation, RPC, terminal write and recovery evidence was flattened or held only in memory. The Runner attaches bounded causes and observed execution outcomes to the job record when storage is available. A storage failure remains a live or logged observation. Clients request updated wire fields explicitly. | [Runner jobs and restart](../codex-runner/test/workflow-jobs.test.mjs) |
| Browser | The shared reader previously inferred mutation rejection from HTTP status and a code. Explicit admission and dispatch evidence now govern disposition. Success and error decoding are bounded. Conversation receipts validate the submitted identity before clearing the pending record. | [Browser error behavior](../test/error-propagation.test.mjs) and [Conversation submission](../test/conversation-ui.test.mjs) |
| Credential compensation and indexing | The primary credential error survives a secondary compensation failure. Lexical retrieval keeps the known stage and cause of degraded semantic retrieval. The optional embedding store retains the last classified chunk failure when the index can persist it. | [Credential compensation](../test/error-propagation.test.mjs) and [knowledge readiness](../test/advisor-knowledge-ui.test.mjs) |

A truly unknown service exception retains a bounded generic incident reference. Anonymous denials remain generic. Those cases can be classified when the available evidence and calling boundary are established. The pending inventory is larger than that set.

## Rollout

Use the normal release procedure after review. Runtime release 29 applies migration 0020 before the updated Worker consumes persisted operation evidence. Runner release 23 reads historical job records and writes bounded version 2 diagnostics in the existing state directory. Keep a copy of the job volume if an older Runner record reader may be needed for rollback. Existing service clients can continue using the old response shape. [Runtime PostgreSQL operations](runtime-postgresql.md) · [Runner compatibility](../codex-runner/README.md)
