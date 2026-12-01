# ADT failure propagation audit

The baseline is main at 1f563acf492066e85cd09812ad47a5205a9cde73. The search covered 524 first-party application, Runtime, Runner, script and workflow files. It found 5,317 candidates in 2,581 original file, function and operation groups.

All 5,317 baseline candidates were reviewed at their source and relevant callers. The findings ledger records the correction, downstream impact, safety constraints, and regression coverage for each of the 33 original findings. [Findings inventory](observability-audit.csv)

| Audit outcome | Count |
| --- | ---: |
| Baseline candidates discovered | 5,317 |
| Candidates reviewed and classified | 5,317 |
| Original findings identified and corrected | 33 |
| Groups of corrected paths with shared remediation | 69 |
| Candidates associated with corrected paths | 1,495 |
| Candidates with an established disposition for existing behavior | 3,822 |
| Unresolved or unassessable candidates | 0 |

The paths below include the original findings and additional defects discovered in caller review. A candidate can be a catch, guard, error construction, response projection, or other site in a single failure path. The grouped remediation count measures shared paths. [Candidate inventory](observability-sites.csv)

## Disposition groups

| Group | Sites | Behavior at the boundary |
| --- | ---: | --- |
| E1 | 57 | The original exception reaches the enclosing caller by identity. A caller that remaps it has its own audit site. |
| E2 | 63 | Schema evaluation produces validation evidence. Sites that consume that evidence are tracked separately. |
| E3 | 5 | The literal records normal lifecycle progression or successful completion. |
| E4 | 30 | The primary response or outcome is already established when body or transport resource cleanup begins. |
| E5 | 0 | Unverified authentication and authority checks return a common denial to protect resource existence, replay state, and credentials. |
| E6 | 67 | A named Workflow state or authority precondition blocks the operation. Retry decisions continue to use durable state. |
| E7 | 147 | The original exception reaches the shared HTTP mapper. The mapper owns the safe response projection. |
| E8 | 186 | A predicate reads a specific parser, HTTP, or typed error result. The response and fallback branches are separate candidates. |
| E9 | 43 | Definition repositories carry typed conflict and missing-record evidence into the route mapper. |
| E10 | 9 | Delivery expressions select the exact revision, concurrency settings, or validation steps. |
| E11 | 6 | A literal records replay policy. The accompanying cause is established at the error construction or response site. |
| E12 | 55 | Deadlines, cancellation signals, and serial transitions govern execution. Their callers report the outcome. |
| E13 | 17 | Runner routes reject malformed inputs before admitting work. Credential and configuration input values remain private. |
| E14 | 40 | Runner client parsers give the owning service a bounded schema failure. Untrusted field values remain private. |
| E15 | 17 | Proposal revisions, state, and execution evidence must agree before a mutation is admitted. |
| E16 | 122 | Verification and smoke scripts report their observed execution and cleanup through CI. |
| E17 | 31 | Workflow storage rejects invalid historical state and the management boundary reports a distinct storage-data failure. |
| E18 | 16 | Environment configuration is optional and absent configuration yields an empty catalogue. |
| E19 | 22 | The caller’s scoped authority proof or applicable attestation does not match. The response withholds protected record identities. |
| E20 | 17 | Release manifest readers reject invalid metadata before presenting it as an installed or expected release. |
| E21 | 30 | An unavailable scoped reference does not reveal content or existence in another repository. |
| E22 | 16 | The strict Runner state reader rejects malformed job or latch records and withholds their contents. |
| E23 | 0 | The request’s identity or route disagrees with its scoped operation before admission. |
| E24 | 20 | The Artifact operation rejects invalid input, conflicting identities, or protected data before dispatch. |
| E25 | 76 | The shared HTTP mapper projects an already selected code or validated diagnostic without raw error data. |
| E27 | 203 | The original syntax contains comparisons and reads of status or validation values. The enclosing response, fallback, or recovery is tracked separately. |
| E28 | 37 | Session, identity, redirect, or request-origin checks preserve generic denials at unverified boundaries. |
| E29 | 41 | Protected OAuth logging retains the phase or configuration code. Redirects contain fixed outcome codes. |
| E30 | 63 | Build and smoke-tool failures are reported through the corresponding check. |
| E31 | 74 | Delivery branches report the selected revision or condition through the Actions step and job state. |
| E32 | 102 | Request and receipt readers reject invalid data without reflecting raw input. |
| E33 | 25 | Workflow composition and authoring preconditions prevent invalid definitions from admission. |
| E34 | 23 | Signed authentication and credential-envelope checks use fixed pre-admission rejection codes. |
| E35 | 49 | Runner capacity, scope, workspace, and revision checks report their local admission decision. |
| E36 | 63 | Parsers and storage operations report their validated schema or revision conflict. |
| E37 | 86 | Service result projections carry the finite code, status, and associated evidence. |
| E38 | 5 | The conditional reads validated state. Its effect branches have their own dispositions. |
| E39 | 5 | The pure decision or graph traversal returns a documented absence. |
| E40 | 0 | The response field carries a previously selected safe cause or status. |
| E41 | 110 | Scoped operations enforce the applicable version, identity, or state precondition. |
| E42 | 70 | Build policy, release validation, and smoke probes report the failed assertion or observed state through CI. |
| E43 | 6 | A best-effort callback or presentation occurs after the security decision and its cause are established. |
| E44 | 33 | Conversation scope, active head, capacity and idempotency fences report the local rejection with protected references withheld. |
| E45 | 13 | Codex admission, terminal states and scoped job lookups retain the applicable local decision. |
| E46 | 31 | Exact Agent admission checks enforce the frozen plan, current grant and dispatch deadline. |
| E47 | 2 | The signed Runtime gate rejects invalid envelopes before execution. Anonymous liveness intentionally withholds dependency details. |
| E48 | 33 | Startup rejects invalid or inaccessible configuration and records the bounded bootstrap stage. |
| E49 | 35 | A diagnostic label projects an already determined observation or the lack of a verified result. |
| E50 | 43 | App Server request and lifecycle fields retain bounded protocol failures or describe a documented execution state. |
| E51 | 9 | Isolated diagnostic interruption and temporary-file cleanup use their reserved budget after the primary result. |
| E52 | 11 | Compatibility and scoped probes keep their established boolean or empty result. Other authenticated diagnostics expose the relevant dependency. |
| E53 | 32 | The local utility checks supported options or emits a deterministic fixture result. |
| E54 | 38 | An optional UI element or local draft has no receipt or action to render. Browser storage and clipboard failures remain local. |
| E55 | 9 | A malformed optional historical diagnostic is withheld. Required snapshots have a separate storage-data error. |
| E56 | 32 | Advisor authorizes disclosure of safe classifications. Restricted content and request references stay outside the model result. |
| E57 | 41 | The local scope, deadline or retry rule supplies a bounded decision. The primary execution failure remains in the operation record. |
| E58 | 121 | A local validator or delivery command reports its selected action, refusal, or verified absence. |
| E59 | 94 | Artifact parsers and response mappers preserve the applicable validation or observed operation result. |
| E60 | 66 | Graph transitions and scoped callbacks keep the admitted attempt, and route validation rejects invalid requests before dispatch. |
| E61 | 33 | Runner responses project signed operation, readiness and lifecycle evidence through the finite protocol. |
| E62 | 40 | Durable state records the observed Runner control outcome under the existing admission and storage rules. |
| E63 | 47 | Frozen credential references, provider configuration and scope are checked before provider entry. |
| E64 | 19 | Checkpoint operations validate scoped authority and distinguish missing or malformed state from unavailable storage. |
| E65 | 22 | Workflow definition operations report typed authoring and dependency conflicts before committing changes. |
| E66 | 8 | Adrian lifecycle observations disclose filtered data while exact-call enforcement retains the specific verdict or failure. |
| E67 | 4 | Confirmed credential replacement or revocation already removed the previous binding before ciphertext retirement. |
| E68 | 24 | Knowledge guards report a verified namespace, document, scan or revision limit. |
| E69 | 20 | Operational readiness projections retain the specific prerequisite or observation. |
| E70 | 8 | Settled dependency reads retain the outcome of each slot for its own caller. |
| E71 | 39 | Artifact input and revisions are validated before admitting a different operation. |
| E72 | 49 | Provider selection, configuration and capability guards run before dispatch. |
| E73 | 73 | Exact attempt, approval, interaction and revision checks govern resumed work. |
| E74 | 33 | Frozen Workflow, tool and repository inputs determine pre-admission eligibility. |
| E75 | 31 | The Runtime coordinator owns live Workflow creation. The legacy tool gateway is excluded by Runtime admission. |
| E76 | 13 | Startup validates the database, service configuration and initialization requirements. |
| E77 | 7 | A lease fence, invalid statement or missing row has a known local result. A discarded connection preserves the transaction exception. |
| E78 | 76 | Authenticated actions report their scoped local input and authority checks. |
| E79 | 33 | Contract parsers and projections withhold invalid stored values and output. |
| E80 | 75 | Repository and credential operations verify the scope and observed revision. |
| E81 | 130 | Runner status output preserves the validated prerequisite, compatibility or lifecycle state. |
| E82 | 117 | Signed service handlers validate admission or project a bounded operation observation. |
| E83 | 43 | Local validation or an optional view result preserves the relevant boundary and caller. |
| E84 | 26 | Views keep placeholder and empty optional states while classified dependency replies retain their safe evidence. |
| E85 | 61 | Authenticated routes report a known invalid input or missing scoped resource. They send real repository and transport failures through the owning mapper. |
| E86 | 22 | The source checks a local value, authority fence, or optional projection. The enclosing response carries any classified dependency failure. |
| E87 | 4 | Independent summary, decoration, or interruption follows an established outcome. This work cannot establish or repeat the original execution. |
| E88 | 7 | Compatibility paths preserve their finite legacy result. Current authority and execution use their own validated contracts. |
| E89 | 7 | The knowledge relation graph reports local missing, competing, or cyclic relations and bounded applicability. |
| E90 | 7 | Repository layout, revision, or receipt validation checks the local contract and preserves the distinctions from remote failures. |
| E91 | 35 | The response shows a known scoped state or prerequisite. Each dependency that can fail has its own observation boundary. |
| E92 | 9 | The scoped contract allows a missing record, unsupported legacy capability, or missing optional historical fields. |
| E93 | 3 | An ancillary step can fail while the independent primary result remains established. |
| F1–F69 | 1,495 | Corrected information-loss paths grouped by their shared boundary. |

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
| Runtime scheduler recovery | Local callbacks preserve PostgreSQL, checkpoint state and authority, and graph-node processing and authority causes. Remote callback failures retain the observed transport or response evidence. Recovery stores the first and latest specific causes alongside the scheduler classification. Authenticated Workflow details include the safe broker request reference when available. Approved Advisor diagnostics include the causes with operator references omitted. | [PostgreSQL scheduler integration](../test/integration/postgres-runtime-integration.test.mjs) · [Runtime callback tests](../adt-runtime/test/langgraph.test.mjs) |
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
| Knowledge and Advisor publication | Repository reads retain GitHub transport, HTTP and decoding causes. Failed publication and unconfirmed persistence retain their distinct causes. Assistant-generated verification reports retain invalid JSON, invalid schema and unverified evidence outcomes. A Runtime that rejects the new proposal field before dispatch receives the legacy bookkeeping request. | [Knowledge regression](../test/advisor-knowledge.test.mjs) · [Advisor PostgreSQL integration](../test/integration/advisor-lifecycle-postgres.test.mjs) |
| Operational and Artifact preview reads | The diagnostic page preserves a separate safe cause for Runner authentication, control, workspace and job observations. Artifact previews preserve repository causes alongside an incident reference for unknown failures. | [Runner diagnostics](../test/operational-diagnostics.test.mjs) · [Preview route](../test/artifact-preview-route.test.mjs) |
| Provider polling and cancellation | OpenAI Responses keeps the existing task identity and bounded HTTP or response-read cause. The deadline includes body consumption. Runtime provider operations retain specialized provider rejection, bounded decoding and Work IQ stages. | [OpenAI Responses](../test/openai-responses-adapter.test.mjs) · [Runtime provider verification](../adt-runtime/test/provider-failure-evidence.test.mjs) |
| SQLite bootstrap | Promotion and rollback failures are separate observations. A partial copy keeps a pending marker that prevents the next Runner process from opening that state. | [SQLite tests](../codex-runner/test/sqlite-storage.test.mjs) |
| Runtime dependency diagnosis | The signed probe carries the PostgreSQL or broker cause to the authorized diagnostics panel. The Worker supports the historical read request when the optional cause field is rejected. | [Management diagnostics tests](../test/runtime-management-diagnostics.test.mjs) |
| Workflow storage reconciliation | Run creation, retry, graph activation and legacy approval writes used follow-up reads that could replace the initiating PostgreSQL cause. Exact matching receipts can resolve the operation. An unsuccessful proof read retains the primary cause and a separate reconciliation cause. | [Graph activation storage](../test/graph-activation-storage.test.mjs) · [Approval storage](../test/phase14-approval.test.mjs) |
| Runtime callback probes | An authenticated gateway can produce a typed PostgreSQL cause. Runtime distinguishes it from dispatch, HTTP, decoding and schema failure and returns it to capable clients. Legacy requests receive their established wire shape. | [Signed callback integration](../test/integration/runtime-execution-path-diagnostic.integration.test.mjs) |
| Managed repository and infrastructure observations | Managed repository authorization classifies bounded GitHub scope, transport, HTTP and response evidence. Runner containment preserves filesystem inspection failures. The immutable release check requires verified absence. The freshness and Workflow history views preserve a safe observation cause or reference. | [GitHub installation credentials](../test/github-installation-credentials.test.mjs) · [Runner Repository Manager](../codex-runner/test/repository-manager.test.mjs) · [Workflow history](../test/workflow-diagnostics-routes.test.mjs) |
| Advisor and Conversation evidence | An exact knowledge read retains its relationship lookup failure for the authenticated user. Proposal comparison retains separate failures while displaying verified GitHub evidence. Definition reconciliation records a failed lookup with its cause and keeps the publication outcome unconfirmed. Conversation reference rechecks preserve their established rejection code and carry a bounded cause for authenticated upstream outages. | [Knowledge fallback and scope](../test/advisor-knowledge.test.mjs) · [Advisor lifecycle](../test/integration/advisor-lifecycle-postgres.test.mjs) · [Conversation integration](../test/integration/conversation-postgres.test.mjs) |
| Operator and configuration observations | Bounds on OAuth and commissioning responses preserve the observed phase. Diagnostics, Codex catalogue and MCP policy inspection retain safe causes. Policy read failures keep tools blocked. Ancillary Artifact cache and detached credential cleanup preserve a bounded cause alongside the known mutation state. | [OAuth callback](../test/auth-hotfix.test.mjs) · [Runner reads](../test/operational-diagnostics.test.mjs) · [MCP policy](../test/mcp-policy-security.test.mjs) · [Catalogue tests](../test/artifact-catalogue.test.mjs) |

## Intentionally generic results

Unverified authentication uses bounded denials to protect credentials, replay state, and the existence of resources outside the caller's scope. The exact denial remains available for enforcement. A genuinely unknown exception uses the safe generic service code and a correlation reference where the boundary supports one. Optional work can retain a limited confirmation or fallback state when durable primary evidence already determines the result. The site inventory records the relevant rationale for those cases.

## Rollout

Use the normal release procedure after review. Runtime release 29 applies migration 0020 before the updated Worker consumes persisted operation evidence. Runner release 23 reads historical job records and writes bounded version 2 diagnostics in the existing state directory. Keep a copy of the Runner state volume if an older build may need to read it after rollback. The volume also contains the emergency latch and its latest restart observation. Existing service clients can continue using the old response shape. [Runtime PostgreSQL operations](runtime-postgresql.md) · [Runner compatibility](../codex-runner/README.md)

An interrupted legacy SQLite copy can leave `.adt-bootstrap-pending` in the SQLite home. The Runner reports the startup cause and requires operator verification of the copied files and their rollback state before reuse. [Runner SQLite bootstrap](../codex-runner/src/sqlite-storage.ts)
