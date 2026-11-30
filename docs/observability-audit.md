# ADT failure propagation audit

The baseline is main at 1f563acf492066e85cd09812ad47a5205a9cde73. The search covered 524 first-party application, Runtime, Runner, script and workflow files. It found 5,317 candidates in 2,581 original file, function and operation groups.

- The findings report tracks 33 original defects. Each original finding has a recorded correction at its named boundary. The dispositions identify intentional generic outcomes and any remaining caller review. [Findings inventory](observability-audit.csv)
- The candidate report classifies 4,196 sites by the behavior at the candidate boundary. Of these, 1,196 are associated with corrected information-loss paths grouped by shared boundary. The remaining 1,121 candidates still need source and caller review. That count includes possible additional defects and expected control flow. [Candidate inventory](observability-sites.csv)

## Disposition groups

| Group | Sites | Behavior at the boundary |
| --- | ---: | --- |
| E1 | 73 | The original exception reaches the enclosing caller by identity. A caller that remaps it has its own audit site. |
| E2 | 70 | Schema evaluation produces validation evidence. Sites that consume that evidence are tracked separately. |
| E3 | 5 | The literal records normal lifecycle progression or successful completion. |
| E4 | 24 | The primary response or outcome is already established when body or transport resource cleanup begins. |
| E5 | 5 | Unverified authentication and authority checks return a common denial to protect resource existence, replay state, and credentials. |
| E6 | 80 | A named Workflow state or authority precondition blocks the operation. Retry decisions continue to use durable state. |
| E7 | 135 | The original exception reaches the shared HTTP mapper. The mapper owns the safe response projection. |
| E8 | 187 | A predicate reads a specific parser, HTTP, or typed error result. The response and fallback branches are separate candidates. |
| E9 | 45 | Definition repositories carry typed conflict and missing-record evidence into the route mapper. |
| E10 | 6 | Delivery expressions select the exact revision, concurrency settings, or validation steps. |
| E11 | 12 | A literal records replay policy. The accompanying cause is established at the error construction or response site. |
| E12 | 54 | Deadlines, cancellation signals, and serial transitions govern execution. Their callers report the outcome. |
| E13 | 26 | Runner routes reject malformed inputs before admitting work. Credential and configuration input values remain private. |
| E14 | 50 | Runner client parsers give the owning service a bounded schema failure. Untrusted field values remain private. |
| E15 | 34 | Proposal revisions, state, and execution evidence must agree before a mutation is admitted. |
| E16 | 122 | Verification and smoke scripts report their observed execution and cleanup through CI. |
| E17 | 31 | Workflow storage rejects invalid historical state and the management boundary reports a distinct storage-data failure. |
| E18 | 6 | Environment configuration is optional and absent configuration yields an empty catalogue. |
| E19 | 23 | The caller’s scoped authority proof or applicable attestation does not match. The response withholds protected record identities. |
| E20 | 15 | Release manifest readers reject invalid metadata before presenting it as an installed or expected release. |
| E21 | 24 | An unavailable scoped reference does not reveal content or existence in another repository. |
| E22 | 16 | The strict Runner state reader rejects malformed job or latch records and withholds their contents. |
| E23 | 4 | The request’s identity or route disagrees with its scoped operation before admission. |
| E24 | 20 | The Artifact operation rejects invalid input, conflicting identities, or protected data before dispatch. |
| E25 | 74 | The shared HTTP mapper projects an already selected code or validated diagnostic without raw error data. |
| E27 | 230 | The original syntax contains comparisons and reads of status or validation values. The enclosing response, fallback, or recovery is tracked separately. |
| E28 | 32 | Session, identity, redirect, or request-origin checks preserve generic denials at unverified boundaries. |
| E29 | 41 | Protected OAuth logging retains the phase or configuration code. Redirects contain fixed outcome codes. |
| E30 | 63 | Build and smoke-tool failures are reported through the corresponding check. |
| E31 | 74 | Delivery branches report the selected revision or condition through the Actions step and job state. |
| E32 | 87 | Request and receipt readers reject invalid data without reflecting raw input. |
| E33 | 28 | Workflow composition and authoring preconditions prevent invalid definitions from admission. |
| E34 | 52 | Signed authentication and credential-envelope checks use fixed pre-admission rejection codes. |
| E35 | 70 | Runner capacity, scope, workspace, and revision checks report their local admission decision. |
| E36 | 63 | Parsers and storage operations report their validated schema or revision conflict. |
| E37 | 98 | Service result projections carry the finite code, status, and associated evidence. |
| E38 | 7 | The conditional reads validated state. Its effect branches have their own dispositions. |
| E39 | 4 | The pure decision or graph traversal returns a documented absence. |
| E40 | 2 | The response field carries a previously selected safe cause or status. |
| E41 | 105 | Scoped operations enforce the applicable version, identity, or state precondition. |
| E42 | 70 | Build policy, release validation, and smoke probes report the failed assertion or observed state through CI. |
| E43 | 6 | A best-effort callback or presentation occurs after the security decision and its cause are established. |
| E44 | 33 | Conversation scope, active head, capacity and idempotency fences report the local rejection with protected references withheld. |
| E45 | 13 | Codex admission, terminal states and scoped job lookups retain the applicable local decision. |
| E46 | 24 | Exact Agent admission checks enforce the frozen plan, current grant and dispatch deadline. |
| E47 | 31 | The signed Runtime gate rejects invalid envelopes before execution. Anonymous liveness intentionally withholds dependency details. |
| E48 | 32 | Startup rejects invalid or inaccessible configuration and records the bounded bootstrap stage. |
| E49 | 28 | A diagnostic label projects an already determined observation or the lack of a verified result. |
| E50 | 43 | App Server request and lifecycle fields retain bounded protocol failures or describe a documented execution state. |
| E51 | 9 | Isolated diagnostic interruption and temporary-file cleanup use their reserved budget after the primary result. |
| E52 | 11 | Compatibility and scoped probes keep their established boolean or empty result. Other authenticated diagnostics expose the relevant dependency. |
| E53 | 32 | The local utility checks supported options or emits a deterministic fixture result. |
| E54 | 36 | An optional UI element or local draft has no receipt or action to render. Browser storage and clipboard failures remain local. |
| E55 | 6 | A malformed optional historical diagnostic is withheld. Required snapshots have a separate storage-data error. |
| E56 | 18 | Advisor authorizes disclosure of safe classifications. Restricted content and request references stay outside the model result. |
| E57 | 41 | The local scope, deadline or retry rule supplies a bounded decision. The primary execution failure remains in the operation record. |
| E58 | 120 | A local validator or delivery command reports its selected action, refusal, or verified absence. |
| E59 | 91 | Artifact parsers and response mappers preserve the applicable validation or observed operation result. |
| E60 | 59 | Graph transitions and scoped callbacks keep the admitted attempt, and route validation rejects invalid requests before dispatch. |
| E61 | 60 | Runner responses project signed operation, readiness and lifecycle evidence through the finite protocol. |
| E62 | 40 | Durable state records the observed Runner control outcome under the existing admission and storage rules. |
| E63 | 47 | Frozen credential references, provider configuration and scope are checked before provider entry. |
| E64 | 19 | Checkpoint operations validate scoped authority and distinguish missing or malformed state from unavailable storage. |
| E65 | 22 | Workflow definition operations report typed authoring and dependency conflicts before committing changes. |
| E66 | 8 | Adrian lifecycle observations disclose filtered data while exact-call enforcement retains the specific verdict or failure. |
| E67 | 4 | Confirmed credential replacement or revocation already removed the previous binding before ciphertext retirement. |
| F1–F47 | 1,196 | The corrected information-loss paths share the boundaries described below. |
| U1 | 1,121 | Source and caller review is pending. |

## Reviewed information-loss paths

| Path | First boundary and correction | Verification |
| --- | --- | --- |
| Agent journal, Workflow and Conversation | The terminal Agent outcome previously carried just category and message. The exact attempt now links to its bounded journal evidence. Repository-scoped Workflow and Conversation views can show the Runtime request reference. Advisor projects safe classifications and timing. The report handler uses an internal failure category when unexpected Agent work fails and applies reconciliation to admitted tool calls. | [Agent and Advisor regression tests](../test/error-propagation.test.mjs) |
| Tool execution | The model result and Advisor originally projected different code sets. They now share validated tool codes. A tool can declare a supported error through structured MCP data. The payload remains outside diagnostics. Uncertain calls retain their original admission and reconciliation state. | [Agent lifecycle](../test/agent-tool-lifecycle.test.mjs) and [MCP protocol](../adt-runtime/test/mcp.test.mjs) |
| Cancellation and publication | Cancellation previously reduced an exception to a disposition during aggregation. A scoped durable observation now accompanies that disposition. Publication preserves transport, authority and persistence evidence alongside the disposition. An uncertain managed publication retains the original task claim. | [Cancellation](../test/error-propagation.test.mjs) and [managed publication](../test/managed-publish-no-changes.test.mjs) |
| Runner | Preparation, RPC, terminal write and recovery evidence was flattened or held only in memory. The Runner attaches bounded causes and observed execution outcomes to the job record when storage is available. A storage failure remains a live or logged observation. Clients request updated wire fields explicitly. | [Runner jobs and restart](../codex-runner/test/workflow-jobs.test.mjs) |
| Browser | The shared reader previously inferred mutation rejection from HTTP status and a code. Explicit admission and dispatch evidence now govern disposition. Success and error decoding are bounded. Conversation receipts validate the submitted identity before clearing the pending record. | [Browser error behavior](../test/error-propagation.test.mjs) and [Conversation submission](../test/conversation-ui.test.mjs) |
| Credential compensation and indexing | The primary credential error survives a secondary compensation failure. Lexical retrieval and frozen Workflow context retain the known stage and cause of degraded semantic retrieval. The optional embedding store retains the last classified chunk failure when the index can persist it. | [Credential compensation](../test/error-propagation.test.mjs) and [knowledge readiness](../test/advisor-knowledge-ui.test.mjs) |
| Provider and Runtime discovery | Direct provider requests and Runtime probes retain specific transport, HTTP and decoding failures. Agent readiness failures remain visible before any admitted provider work. | [Provider and stream regressions](../adt-runtime/test/provider-failure-evidence.test.mjs) · [Browser API](../test/error-propagation.test.mjs) |
| Runner operations | Backup inventory reports omitted invalid or unreadable sets. Restore reports primary and rollback failures. Emergency restart evidence survives the latch reload, and capable clients see the stored outcome. | [Runner restore and inventory](../codex-runner/test/sqlite-storage.test.mjs) · [Split Runner](../codex-runner/test/split-runner.test.mjs) |
| Workflow handoffs and exact-call decisions | Checkpoint and node clients preserve transport and bounded decoding causes. The exact-call decision API carries the classified decision failure. The browser retains the request identity until it reads a valid acknowledgement. | [Runtime callback tests](../adt-runtime/test/langgraph.test.mjs) · [Exact-call API and browser tests](../test/agent-tool-routes.test.mjs) |
| GitHub definition requests | Artifact and definition repositories preserve status, transport, bounded response failures, and invalid stored definitions without exposing GitHub payloads. An unreadable DELETE receipt retains the uncertain outcome. | [Definition repository tests](../test/workflow-definition-repository.test.mjs) |
| Runner controls and recovery receipts | The Worker formerly replaced control errors and dropped SQLite recovery details. The scoped API now carries executor, latch, restore and rollback causes to operational controls. A mismatched receipt leaves the action unconfirmed. | [Runner API tests](../test/codex-runner-routes.test.mjs) · [Browser reconciliation](../test/runner-refresh-reconciliation.test.mjs) |
| Artifact reads and variations | Catalogue reads and the Agent prompt picker retain bounded GitHub and Artifact parse causes. Stale results carry the reason for fallback. Variation commits preserve uncertainty until an acknowledged receipt is validated. | [Catalogue refresh](../test/catalogue-refresh-route.test.mjs) · [Agent prompt picker](../test/reusable-artifact-prompts.test.mjs) · [Variation route](../test/variation-route.test.mjs) |
| Internal Runner responses and lost receipts | Executor and Repository Manager clients distinguish bounded decoding failure from transport loss. A later idle executor does not prove that an unacknowledged request never ran. Runtime startup distinguishes inaccessible protected key storage from an invalid key. | [Signed Runner channel and reconciliation](../codex-runner/test/split-runner.test.mjs) · [Runtime startup](../adt-runtime/test/runtime.test.mjs) |
| Repository admission and validation | Authenticated repository admission retains a bounded GitHub HTTP, JSON, schema, transport or authorization persistence observation. Active Artifact validation retains original Markdown and upstream causes. | [Repository authorization](../test/auth-security.test.mjs) · [Artifact validation](../test/artifact-request-failures.test.mjs) |
| Runner job observation | An unsuccessful status read previously returned an ordinary pending state. The bounded failure and correlation persist on the original admitted attempt until a status is verified. An unsuccessful reconciliation also retains a secondary cause alongside the initiating dispatch failure. | [Runner Workflow adapter](../test/codex-runner-workflow-adapter.test.mjs) · [Durable graph tests](../test/phase10-langgraph-execution.test.mjs) · [PostgreSQL persistence](../test/integration/postgres-runtime-integration.test.mjs) |
| Signed readiness and Runtime responses | The implicit wrapping-key handshake used to replace a dependency or transport failure with an invalid-key message. The signed PostgreSQL probe, direct provider response, Agent response and Security Profile test now carry their bounded causes. The readiness reference is derived from the signed nonce. | [Worker regression](../test/agent-runtime.test.mjs) · [Runtime regression](../adt-runtime/test/runtime.test.mjs) |
| Streaming presentation storage | The Runtime previously suppressed provisional stream admission or persistence failures. It now reports a correlated storage cause without changing the provider result. | [Runtime regression](../adt-runtime/test/runtime.test.mjs) |
| Codex functional test | The App Server protocol failure used to disappear behind the test-stage summary. Its bounded rejection, timeout or invalid result now reaches the authenticated test with a compatible legacy response. | [Runner regression](../codex-runner/test/runner.test.mjs) |
| Knowledge status | The status read retains the specific failed Git revision observation alongside the index counts and lexical-search state. | [PostgreSQL integration](../test/integration/advisor-improvement-postgres.test.mjs) |
| Human responses and presentation | A 4xx or mismatched HTTP receipt could discard the selected response while the mutation outcome was still unconfirmed. The browser checks the exact interaction and response and keeps the original submission available for retry. Response polling and authenticated content reads retain validated causes and references. | [Browser regression](../test/conversation-ui.test.mjs) |
| Agent result recovery | A malformed saved result previously failed through the generic callback path. The exact attempt now records invalid stored state with the original journal preserved. PostgreSQL model-result persistence failures retain their classified cause. | [PostgreSQL integration](../test/integration/postgres-runtime-integration.test.mjs) |
| Partial publication and reconciliation | An unsuccessful credential or PR update after a verified branch write remains unconfirmed. GitHub keeps JSON and schema failures separate. Repository Manager retains the first push failure and the reconciliation failure without issuing a second push. | [Publication tests](../test/managed-publish-no-changes.test.mjs) · [GitHub tests](../test/github-pull-requests.test.mjs) · [Repository Manager tests](../codex-runner/test/repository-manager.test.mjs) |
| Catalogue cache verification | The resulting catalogue preserves the cache or GitHub cause and a distinct cleanup failure. The authenticated UI can continue to present validated live repository data. | [Catalogue tests](../test/artifact-catalogue.test.mjs) · [Refresh route tests](../test/catalogue-refresh-route.test.mjs) |
| SQLite backup | The Runner retains the backup process cause beside a cleanup cause, and releases backup maintenance. A completed backup remains available when retention fails. | [SQLite storage tests](../codex-runner/test/sqlite-storage.test.mjs) |
| Verification and maintenance | The release guards confirm the baseline commit before accepting a first manifest. The secret scan reports unreadable tracked files. The maintenance report uses allowlisted npm causes and withholds subprocess payloads. | [Runtime version tests](../test/runtime-revision-validation.test.mjs) |
| Authenticated Workflow detail | A real Runtime launches the Workflow, persists a signed Agent failure in PostgreSQL, and serves the specific cause to the Worker’s run-detail API and authenticated panel. | [PostgreSQL integration](../test/integration/postgres-runtime-integration.test.mjs) |
| Work IQ token exchange | The token deadline covers the response body. A reported HTTP rejection retains its status and a distinct decoding or timeout cause. Redirects are withheld and do not lead to another credential request. | [Work IQ authentication tests](../test/work-iq-auth.test.mjs) |
| Credential write and Agent preparation | Credential and binding writes preserve the reason an unconfirmed database verification could not establish the result. An unusable frozen Agent credential records its specific vault cause on the attempt before model entry. The MCP policy check preserves a failed PostgreSQL read before a mutation. | [Vault tests](../test/provider-credential-vault.test.mjs) · [MCP policy tests](../test/mcp-policy-security.test.mjs) · [PostgreSQL integration](../test/integration/postgres-runtime-integration.test.mjs) |
| Notifications and authenticated evidence reads | The shared response reader checks notification bodies and page contracts. The client retains bounded causes and references in notifications, proposal evidence, Workflow responses and Conversation settings. | [Browser regression](../test/error-propagation.test.mjs) |

A truly unknown service exception retains a bounded generic incident reference. Anonymous denials remain generic. Those cases can be classified when the available evidence and calling boundary are established. The pending inventory is larger than that set.

## Rollout

Use the normal release procedure after review. Runtime release 29 applies migration 0020 before the updated Worker consumes persisted operation evidence. Runner release 23 reads historical job records and writes bounded version 2 diagnostics in the existing state directory. Keep a copy of the Runner state volume if an older build may need to read it after rollback. The volume also contains the emergency latch and its latest restart observation. Existing service clients can continue using the old response shape. [Runtime PostgreSQL operations](runtime-postgresql.md) · [Runner compatibility](../codex-runner/README.md)
