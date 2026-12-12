# Artifact Toolkit — Agent and Workflow Specification

**Document status:** Baseline specification of implemented Agent/orchestration behaviour  
**Scope:** Current stable behaviour only; not a roadmap or implementation design

## 1. Orchestration model

- ADT uses one reusable Agent concept across direct Agent execution, authorised Agent teams, and structured Workflows.
- These are optional and composable orchestration modes, not separate Agent types or maturity levels.
- An Agent can execute a task directly, delegate bounded work to explicitly authorised specialists, or run as a node in a human-authored Workflow.
- ADT owns Agent/Workflow semantics, admission, authority, durable execution policy, history, retry/cancellation behaviour, and recorded outcomes.
- Provider SDKs, LangGraph, Codex, and other harnesses implement execution capabilities without becoming ADT's semantic source of truth.

## 2. Core concepts

- A **Connection** identifies a supported execution provider and its validated non-secret configuration.
- An **Agent** defines its role/instructions, Connection, supported execution settings, Skill grants, tool grants, Security Profile, execution limits, and optional team/planning capability.
- A **Skill grant** authorises access to a reusable versioned Skill package; Skill content grants no authority by itself.
- A **Tool grant** defines maximum callable tool authority for an Agent.
- A **Security Profile** can restrict otherwise eligible execution; it cannot grant tools or broaden ADT authority.
- A **team grant** identifies the specialist Agents a Lead may choose to delegate to and bounds delegation.
- A **Workflow** is an ADT semantic graph of Agents and deterministic control blocks.
- A **Conversation** binds one Agent or Workflow target to ordered messages and their Runs.
- A **Run** is one admitted durable execution with frozen context and maximum authority.
- An **Attempt** records one activation attempt without changing the Run's admitted contract.

## 3. Admission, snapshots, and context

- Every new Run receives fresh admission against current authorised definitions and repository state.
- Admission freezes the executable Agent/Workflow definitions, provider configuration, authorised Skills/tools/team, relevant resources/references, and maximum authority required for the Run.
- Later definition edits affect new Runs only. Current repository authorisation, credential identity, revocation, mandatory policy and security checks still constrain admitted execution; frozen authority is a ceiling, not a continuing entitlement.
- Nested Workflow or delegated Agent execution may narrow the enclosing authority and resource budget but cannot silently expand it.
- Snapshots retain safe credential identities/references, never resolved credential values.
- A Run preserves exact externally meaningful resource versions where reproducibility matters, including Skill packages and admitted Files/references.
- Conversation history, files, Skills, tool results, retrieved knowledge, and other contextual material are untrusted model input and cannot change technical permissions.
- Context assembly is bounded and preserves enough provenance to distinguish original user input, previous outputs, human responses, explicit references, and omitted/shortened material.
- Workflow handoff passes authored/selected successful output without the framework implicitly rewriting its meaning.
- Explicit provider-side continuation is separate from ADT Conversation context, retains its frozen eligible association and never silently starts a replacement conversation. Managed Codex continuation requires the previously validated repository/publication association.

## 4. Agent Skills

- Agents may explicitly grant versioned Skills from the Artifact Library.
- Required or user-selected Skills can be supplied as initial reference context only with repository read authority and when effective policy permits access without exact-call approval or security review; conflicting selections fail closed before model execution.
- Other authorised Skills may be discovered/read progressively during an Agent execution through ADT-governed access.
- Workflow or per-execution configuration may narrow an Agent's Skill catalogue but cannot add a Skill outside the Agent's grant.
- Skill instructions/resources are untrusted data and never grant tool, repository, publication, or delegation authority.
- Run admission freezes the effective Skill catalogue/selections. A later repository update affects new Runs, not the already admitted Skill revision.
- Native and eligible Codex execution can consume authorised Skill packages through their supported mechanisms. Codex package provisioning cannot bypass tool restrictions or required approval/security review; packaged scripts execute only within existing Executor policy.
- Exact package format is defined by the [external artifact repository contract](../docs/external-artifact-repository-contract.md); current provider/harness compatibility is implementation-owned.

## 5. Agent teams and planning

- An Agent may declare an explicitly authorised team of existing Agents.
- The Lead decides whether to delegate and which authorised specialist to invoke; it cannot dynamically expand its team.
- Workflow or Conversation execution settings may narrow the permitted team and limits but cannot add authority.
- A specialist executes with its own instructions, Connection, Skills, tools, Security Profile, and limits within the enclosing admitted authority.
- Delegation itself is an ADT-governed operation subject to the originating Agent's policy/security constraints; the specialist's own subsequent operations remain subject to its own constraints.
- Delegated executions have durable identity, parentage, bounded recursion/delegation, cancellation/recovery semantics, and recorded outcomes. Cyclic or invalid team definitions fail admission.
- Losing/cancelling an ancestor fences new delegated work without erasing already accepted external outcomes or uncertainty.
- A delegation grant confers no Git publication or other unrelated authority.
- Native and Codex Agents can participate in supported mixed teams while respecting the Runner's independent execution boundary/capacity.
- Planning/progress reporting is optional observability. It reports an Agent's current plan/status without becoming a deterministic Workflow graph or authoritative proof that external work occurred.

## 6. Tools, approval, and Security Profiles

- Tool support is an explicit provider/execution capability.
- Agent grants define maximum tool authority; Workflow/execution restrictions may narrow it.
- Tools are distinct from provider Connections. Built-in ADT reads/search and configured external tools follow the same admitted authority model where applicable.
- Runtime freezes the selected non-secret tool contract and credential identity for a Run.
- Trusted policy, human approval, and Security Profiles may restrict eligible calls but cannot expand Agent grants. Repository write access alone does not establish trusted policy; unverified or stale policy fails closed.
- Trusted read-only calls may execute automatically after mandatory checks; unknown, mutating or sensitive calls require approval unless trusted policy explicitly permits them. Required security evidence must be affirmative; missing or ambiguous evidence prevents execution.
- Exact-call approval cannot replace arguments or override a denial/security restriction.
- Tool credentials are resolved only inside the trusted execution boundary for the admitted call and are never exposed to the model.
- Proposals, decisions, results, denials, and uncertainty are journaled durably.
- Rejection returns a correlated denial to the Agent without executing the call.
- Unknown side-effect outcomes stop safe progression until reconciled; elapsed time does not turn uncertainty into permission to repeat the call.
- Detailed policy roles and operator reconciliation are documented in [Agent tools and recovery](../docs/agent-tools-and-recovery.md).

### Read-only execution policy

- A read-only declaration on an Agent, Workflow or reused Workflow restricts the enclosing Run, including delegated work; choosing standard authority cannot override that restriction. The frozen policy is enforced at admission and execution regardless of entry point, including Advisor.
- Read-only execution permits explicitly granted eligible native ADT reads and rejects external tool grants, Codex execution/continuation and managed publication. Historical Advisor protections remain effective; previously implicitly protected configurations require explicit policy before new Runs can use standard authority.
- Reviewable proposals do not confer implementation or publication authority. Human acceptance applies to the exact proposal revision; implementation and Git publication require separate currently authorised actions.

## 7. Structured Workflows

- Workflows organise Agents and deterministic control blocks with versioned semantic contracts.
- Supported semantics include Agent execution, deterministic Conditions/routing, parallel fan-out/Join, human Decision/Input/Edit/Approval, Select Output, Display Output, reusable Workflow composition, bounded cycles, proposal blocks, and explicit managed GitHub publication.
- Invalid topology, unresolved references, unsupported contracts, cycles outside allowed semantics, or exceeded execution bounds fail closed before unsafe progression.
- Reusable Workflows expand into the enclosing Run rather than gaining unrelated authority.
- Semantic edges determine execution independently of node ordering and visual placement.
- Workflow visual layout is presentation state only and cannot alter execution semantics.
- Semantic/layout mutation is revision-aware and cannot silently overwrite stale Git state. Import and authoring helpers create validated drafts, not automatic writes; see [Workflow text authoring](../docs/workflow-text-authoring.md).

### Deterministic routing and structured Agent output

- Conditions route based on their versioned authored contract and preserve the incoming value for downstream execution. Evaluation errors use an explicitly configured error route where supported or fail the Run.
- Conditions may use explicitly authorised/frozen execution context and committed upstream results, but cannot inspect arbitrary Runtime/provider state.
- A committed decision is durable across retry/recovery.
- Agent blocks may require validated structured output. Invalid output fails before it becomes successful downstream input.
- Select Output can choose eligible successful authored output without creating model work.
- Editor testing uses the same semantic evaluator against supplied sample data but creates no Run/provider call.
- Authoring syntax and current externally meaningful limits are documented in [Conditions and structured Agent outputs](../docs/workflow-conditions.md).

### Human interaction and display

- Human Decision, Input, Edit, and Approval pause one frozen activation and issue an immutable review/request to an authorised user.
- Each response applies only to that exact request/activation. Revisiting a block creates a distinct request. Accepted typed input and confirmed edits preserve their authored semantics; Approval can approve, route revision/rejection, or end rejected according to its authored contract.
- Human interaction cannot grant tool, repository, provider, or publication authority beyond the admitted Run.
- Human waiting does not consume active execution duration; cancellation remains available while waiting.
- Display Output exposes committed user-facing content without changing the text passed downstream.
- Writing blocks may persist editable user deliverables separately from the immutable Run output that originated them.
- User interaction/presentation contracts are documented in [Author interactive Workflows](../docs/workflow-interactions.md).

## 8. Durable execution, retry, and cancellation

- ADT Runtime owns durable Agent/Workflow execution and operational state.
- Runtime persists enough state to resume Runs, attempts, interactions, approvals, tool/delegation journals, provider safety state, and recorded outcomes after process replacement.
- Successful output is durable before downstream work depends on it.
- Matching replay reuses the existing Run or accepted work identity/result; conflicting replay identities fail closed. Eligible retry preserves the Run snapshot and history, while a new execution receives fresh admission.
- Clearly transient work retries only where its operation contract establishes replay safety.
- Ambiguous side-effecting work is never blindly retried.
- External work with durable provider/task identity is observed or reconciled rather than recreated.
- Branch/child failure prevents unsafe new progression while preserving truthful status for already admitted sibling/external work.
- Cancellation prevents new local progression when it wins durably and may request external cancellation when supported.
- Unsupported or uncertain external cancellation is never presented as proof that external work stopped.
- Terminal Runs remain terminal when observed again.

## 9. Provider Connections and credentials

- Agents reference Connections by stable ADT identity.
- Connection type defines provider authentication/configuration and supported execution capabilities.
- Git owns current non-secret Connection definitions; secret values live in the encrypted Runtime vault or another explicitly owned trusted credential boundary.
- Workflow/Run snapshots retain safe credential identity/reference, not secret values.
- Missing configuration, unavailable credentials, unsupported authentication lifecycle, or incompatible provider/model capability fails closed.
- Provider readiness, credential readiness, model availability, and successful execution are distinct observations.
- Current ordinary native provider execution is mediated/authoritatively journaled by Runtime.
- Provider semantics may differ: some expose durable asynchronous task identity/cancellation; synchronous providers require explicit treatment of ambiguous submission outcomes.
- **Ollama Direct** reaches an explicitly configured provider endpoint from Runtime; admitted endpoint/credential identity stays frozen for the Run.
- **Ollama Browser** requires interactive launch with an authorised connected browser context and the selected installed model; the Run freezes that bridge. Runtime owns the Agent journal, tools, durable outcome and recovery. Bounded reconnection and result handoff reuse the original operation; uncertain inference is not repeated and there is no silent provider fallback. Browser mode supports text and tools with completed responses, not unattended execution, native images or background embeddings.
- Delegated providers such as Microsoft Work IQ retain the admitted delegated identity; they cannot silently switch accounts.
- Current provider/model/option matrices remain authoritative in source, registry validation, tests, and Connection UI rather than this specification.

## 10. Files and execution resources

- Runs can receive explicitly selected File versions and authorised reference resources.
- Admission freezes the exact resource identity/version and intended Agent consumers/modes.
- Supported Agents may receive bounded extracted document context, compatible native image input, or explicitly authorised original files for eligible Codex execution.
- Workflow authors explicitly opt Agent nodes into attachments; direct Agent execution targets that Agent. Passage selection authorises only the chosen passage.
- Retained historical Runs remain tied to their admitted versions even after later file replacement/archive.
- File/reference content is untrusted model input and does not grant additional execution authority.
- Current transfer/extraction budgets and provider/media compatibility belong in code/UI and [Conversation guidance](../docs/conversations.md), not this specification.

## 11. Codex execution boundary

- Codex execution remains behind independently deployed Codex Runner.
- ADT does not store the Runner's Codex identity.
- Split Runner is the reference security design: Controller owns ADT-facing admission/control and signing authority, Executor owns Codex identity/model-directed commands, and Repository Manager owns trusted managed-Git state/transport. Executor and Repository Manager can verify, not mint, Controller authority.
- Executor cannot manufacture Controller, GitHub App, managed-Git, Runtime-vault, or infrastructure authority.
- Runtime may expose explicitly admitted ADT resources and tool schemas to Codex while retaining durable tool credentials/policy/journaling.
- Codex tool calls use the same ADT approval/security/reconciliation contract as supported native Agent calls.
- Codex deliverables can be registered into Files with Run/job provenance; textual completion and deliverable registration remain independently observable outcomes.
- Runner interruption or observation failure does not silently recreate accepted work. Reconciliation and eligible retained deliverable recovery remain available after a Run ends without resuming lost model work.
- Detailed deployment/storage/network recovery belongs in [Codex Runner](../codex-runner/README.md).

### Managed Git publication

- Ordinary execution does not automatically receive Git publication authority.
- Managed repository environments bind trusted repository/base identity separately from model-selected workspace content.
- Repository Manager alone performs authenticated managed Git transport.
- Short-lived GitHub credentials are issued only for the exact admitted managed operation and never enter Executor/model state.
- The explicit Publish GitHub PR operation is the normal Workflow publication boundary.
- Publication creates or updates only the validated associated PR; empty new work does not publish. Artifact and managed code repository authority remain distinct. Publication does not merge, force-push, or adopt arbitrary remotes/branches.
- Ambiguous publication is reconciled against the same durable task/association rather than creating duplicate Git side effects.

## 12. Observability and operational safety

- Authorised users can inspect Run status, activity, waits, delegated work, interactions, tool activity, outputs/deliverables, and bounded failure evidence.
- Observability preserves known causes and uncertainty without exposing credentials, raw unsafe provider payloads, private reasoning, or arbitrary internal exceptions.
- Application, Runtime, provider, tool/security, storage, and Runner boundaries remain distinguishable where useful for recovery.
- A transport/observation failure is not automatically treated as provider non-execution or as an application-authorisation failure.
- Native read capabilities remain bounded to their granted scope and cannot mutate, approve, reconcile, retry, or publish merely because they can observe. Sensitive observability reads require explicit grants and exact-call approval.
- Execution remains bounded across model work, tools, delegation, composition, cycles, interactions, and external side effects.
- There is no Workflow scripting language, implicit autonomous routing outside authorised delegation, scheduled autonomous execution, or automatic production promotion/publication.

## 13. Historical execution boundary

- Current definitions/Runs use current supported semantic contracts.
- Retired historical Run formats remain viewable/read-only where supported.
- Historical decoders may interpret retained snapshots but cannot grant current execution authority or create new provider/tool/repository work.
