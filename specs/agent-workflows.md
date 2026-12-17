# Artifact Toolkit — Agent and Workflow Specification

This specification covers current Agent and Run behaviour within ADT's [architectural invariants](../ARCHITECTURE.md#key-architectural-invariants).

## 1. Orchestration model

- The same Agent can execute directly, delegate bounded work to authorised specialists or run in a structured Workflow. A Workflow Agent may itself lead a team.
- All modes share Run admission, authority, history, retry, cancellation and outcome contracts.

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
- Editing a definition does not rewrite an admitted Run. Current repository authorisation, credential identity, revocation, mandatory policy and security checks can prevent further execution, including on retry or resume.
- Nested Workflows and delegated Agents cannot expand the enclosing authority or resource budget.
- Snapshots retain safe credential identities/references, never resolved credential values.
- A Run preserves exact externally meaningful resource versions where reproducibility matters, including Skill packages and admitted Files/references.
- Conversation history, files, Skills, tool results, retrieved knowledge, and other contextual material are untrusted model input and cannot change technical permissions.
- Context assembly is bounded and preserves enough provenance to distinguish original user input, previous outputs, human responses, explicit references, and omitted/shortened material.
- Workflow handoff passes the original input or selected successful output unchanged. Additional references to published Agent output can use only eligible results already available on the current Run path.
- Provider-side continuation requires an explicit, frozen association independent of Conversation history. Managed Codex work requires the previously validated repository and publication association to continue. ADT cannot silently start a replacement conversation.

## 4. Agent Skills

- An Agent’s grants define its maximum Skill catalogue. Workflow and per-Run settings can narrow it. Admission pins the effective selections and [package revisions](../docs/external-artifact-repository-contract.md#agent-skills). An inaccessible revision cannot be silently replaced.
- Required or selected Skills load as untrusted initial context. Initial loading and Codex package provisioning require repository read authority. ADT rejects the configuration before model execution if effective tool restrictions deny access or if access requires exact-call approval or Security Profile evaluation. For Codex this applies to every provisioned package, including optional Skills.
- Model-directed native discovery and reads follow the Agent's tool restrictions, approval, security and budget checks. Activity distinguishes available packages from recorded reads by revision.
- Codex can run packaged scripts only within Executor policy. Skill content grants no tool, delegation, repository or publication authority.

## 5. Agent teams and planning

- An Agent may declare an explicitly authorised team of existing Agents.
- The Lead decides whether to delegate and which authorised specialist to invoke; it cannot dynamically expand its team.
- Workflow or Conversation execution settings may narrow the permitted team and limits but cannot add authority.
- A specialist executes with its own instructions, Connection, Skills, tools, Security Profile, and limits within the enclosing admitted authority.
- The originating Agent's policy and Security Profile govern delegation. Any required approval covers the exact specialist, objective, file versions and access modes. A specialist's calls require their own checks and inherit enclosing restrictions.
- Delegated executions have durable identity, parentage, bounded recursion/delegation, cancellation/recovery semantics, and recorded outcomes. Cyclic or invalid team definitions fail admission.
- Losing or cancelling an ancestor stops new delegated work. Recorded results and uncertain external outcomes remain available for reconciliation.
- A delegation grant confers no Git publication or other unrelated authority.
- Native and Codex Agents can work together. A descendant cannot reuse a Runner slot occupied by a Codex ancestor, even through a native intermediary.
- Optional plans describe intended work. Only execution records, tool results and delivery receipts establish outcomes.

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

- A read-only declaration on any Agent, Workflow or reusable Workflow in the admitted configuration restricts the entire Run, including delegated work. A standard declaration cannot override it. ADT enforces the restriction at admission and throughout execution from every entry point.
- Read-only Runs allow explicitly granted native ADT reads and reject external tool grants, Codex execution or continuation, and managed publication. Historical Advisor protections persist. [Configure an explicit policy](../docs/advisor-setup.md#configure-the-workflow) before launching a previously implicit Advisor configuration.
- Read-only Runs can produce proposals for review. Human acceptance covers the exact proposal revision. Implementation and Git publication each require a separate, currently authorised human action.

## 7. Structured Workflows

- Workflows organise Agents and deterministic control blocks with versioned semantic contracts.
- Supported semantics include Agent execution, deterministic Conditions/routing, parallel fan-out/Join, human Decision/Input/Edit/Approval, Select Output, Display Output, reusable Workflow composition, bounded cycles, proposal blocks, and explicit managed GitHub publication.
- Invalid topology, unresolved references, unsupported contracts, cycles outside allowed semantics, or exceeded execution bounds fail closed before unsafe progression.
- Reusable Workflows must be explicitly exposed. Composition rejects dependency cycles. Reused Workflows execute within the enclosing Run and return successful terminal output to the parent graph.
- Semantic edges determine execution independently of node ordering and visual placement.
- Workflow visual layout is presentation state only and cannot alter execution semantics.
- Semantics and layout have separate revision checks. [Workflow imports](../docs/workflow-text-authoring.md) create drafts that require normal validation and an explicit save.

### Assisted authoring

- Portable authoring context exposes registered contracts and safe catalogue capabilities. Full Workflow content and Agent instructions require independent grants and approval of each disclosure.
- Authorised Agents can inspect and validate candidates within the ordinary read-only tool, approval, security and evidence boundaries. Invalid candidates produce bounded, actionable diagnostics for correction.
- Validation distinguishes creation from editing, structural errors from repairable references and incomplete checks from success. Evidence applies only to the checked candidate and catalogue observation. Functional correctness and live readiness remain separate.
- New and matching-ID edit transfers load only as unsaved drafts. Failed imports preserve the paste and current work. Replacing meaningful unsaved work requires confirmation. Saving and Run admission remain authoritative.

### Deterministic routing and structured Agent output

- Conditions route based on their versioned authored contract and preserve the incoming value for downstream execution. Evaluation errors use an explicitly configured error route where supported or fail the Run.
- Conditions may use explicitly authorised/frozen execution context and committed upstream results, but cannot inspect arbitrary Runtime/provider state.
- Retry and recovery preserve the committed route and visit count.
- Agent blocks may require validated structured output. Invalid output fails before it becomes successful downstream input.
- Select Output can choose eligible successful authored output without creating model work.
- Editor testing uses the same semantic evaluator against supplied sample data but creates no Run/provider call.
- Authoring syntax and current externally meaningful limits are documented in [Conditions and structured Agent outputs](../docs/workflow-conditions.md).

### Human interaction and display

- Human Decision, Input, Edit and Approval pause a frozen activation for an authorised user. A Run can have one pending Workflow interaction at a time.
- Each visit issues a distinct immutable request. Responses apply only to that request. Users can review decision values before confirmation. ADT validates typed answers against the issued fields and passes confirmed edits unchanged. Approval can proceed, route to revision or rejection, or end the Run as rejected.
- A Workflow response cannot authorise a tool call or repository write. Those operations require independent checks.
- Display Output exposes committed user-facing content without changing the text passed downstream.
- Writing blocks may persist editable user deliverables separately from the immutable Run output that originated them.
- User interaction/presentation contracts are documented in [Author interactive Workflows](../docs/workflow-interactions.md).

## 8. Durable execution, retry, and cancellation

- ADT Runtime owns durable Agent/Workflow execution and operational state.
- Runtime persists enough state to resume Runs, attempts, interactions, approvals, tool/delegation journals, provider safety state, and recorded outcomes after process replacement.
- Successful output is durable before downstream work depends on it.
- Matching replay returns the original Run or accepted result. Reusing an identity for conflicting input fails closed.
- Manual retry is available only for eligible failures. It adds an attempt to the same Run, retaining its input, frozen snapshots and history. A fresh execution gets a new Run and new admission.
- Waiting for human input or approval does not consume active execution time. The Run can still be cancelled while waiting.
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
- Missing configuration, unavailable credentials, unsupported authentication lifecycle, or incompatible provider/model capability fails closed.
- Provider readiness, credential readiness, model availability, and successful execution are distinct observations.
- Runtime coordinates native model execution and records the authoritative outcome.
- Some providers expose durable task identities and cancellation. For synchronous providers, interrupted submission can leave the outcome uncertain.
- **Ollama Direct** reaches an explicitly configured provider endpoint from Runtime; admitted endpoint/credential identity stays frozen for the Run.
- **Ollama Browser** requires interactive launch from an authorised connected tab with the selected model available. The Run remains bound to that tab. Reconnection before dispatch and recovery of completed results are bounded to the same operation. ADT never automatically repeats uncertain inference or switches providers.
- Browser mode supports text and tools with completed responses. Unattended execution, native images and background embeddings are unsupported. See [Ollama setup and recovery](../adt-runtime/README.md#ollama).
- Delegated providers such as Microsoft Work IQ retain the admitted delegated identity; they cannot silently switch accounts.
- Current provider/model/option matrices remain authoritative in source, registry validation, tests, and Connection UI rather than this specification.

## 10. Files and execution resources

- Runs can receive explicitly selected File versions and authorised reference resources.
- Admission freezes the exact resource identity/version and intended Agent consumers/modes.
- Supported Agents may receive bounded extracted document context, compatible native image input, or explicitly authorised original files for eligible Codex execution.
- Workflow authors opt individual Agent nodes into attachments. Direct execution targets the selected Agent. Delegation cannot widen access. A selected passage authorises only that range, even when the original file is available.
- Shortened document input requires acknowledgement or explicit passage selection. Retries preserve the admitted extraction and range.
- Retained historical Runs remain tied to their admitted versions even after later file replacement/archive.
- File/reference content is untrusted model input and does not grant additional execution authority.
- See [Conversation attachments](../docs/conversations.md#compose-reference-and-attach) for selection and coverage controls.

## 11. Codex execution boundary

- Codex execution remains behind independently deployed Codex Runner.
- ADT does not store the Runner's Codex identity.
- Split Runner is the reference security design: Controller owns ADT-facing admission/control and signing authority, Executor owns Codex identity/model-directed commands, and Repository Manager owns trusted managed-Git state/transport. Executor and Repository Manager can verify, not mint, Controller authority.
- Executor cannot manufacture Controller, GitHub App, managed-Git, Runtime-vault, or infrastructure authority.
- Runtime may expose explicitly admitted ADT resources and tool schemas to Codex while retaining durable tool credentials/policy/journaling.
- Codex tool calls use the same ADT approval/security/reconciliation contract as supported native Agent calls.
- Codex collection picks up only files placed in the designated output directory. Registration preserves Run, activation and job provenance and can fail independently of textual completion.
- Runner interruption or observation failure does not silently recreate accepted work. Reconciliation and eligible retained deliverable recovery remain available after a Run ends without resuming lost model work.
- See [Runner resources and recovery](../codex-runner/README.md#adt-resources-and-governed-tools) for collection limits and cleanup.

### Managed Git publication

- Ordinary execution does not automatically receive Git publication authority.
- Managed repository environments bind trusted repository/base identity separately from model-selected workspace content.
- Repository Manager alone performs authenticated managed Git transport.
- Short-lived GitHub credentials cover only the admitted managed operation and never enter Executor, model or durable Runner task state.
- Only the explicit **Publish GitHub PR** block requests managed publication in a Workflow.
- Publication creates or updates only the validated associated PR; empty new work does not publish. Artifact and managed code repository authority remain distinct. Publication does not merge, force-push, or adopt arbitrary remotes/branches.
- Ambiguous publication is reconciled against the same durable task/association rather than creating duplicate Git side effects.

## 12. Observability and operational safety

- Authorised users can inspect Run status, activity, waits, delegated work, interactions, tool activity, outputs/deliverables, and bounded failure evidence.
- Observability preserves known causes and uncertainty without exposing credentials, raw unsafe provider payloads, private reasoning, or arbitrary internal exceptions.
- Application, Runtime, provider, tool/security, storage, and Runner boundaries remain distinguishable where useful for recovery.
- A transport/observation failure is not automatically treated as provider non-execution or as an application-authorisation failure.
- Native read capabilities remain bounded to their granted scope and cannot mutate, approve, reconcile, retry, or publish merely because they can observe. Sensitive observability reads require explicit grants and exact-call approval.
- Execution remains bounded across model work, tools, delegation, composition, cycles, interactions, and external side effects.
- ADT provides no Workflow scripting language, implicit routing outside authorised delegation, scheduled autonomous execution or automatic promotion of Workflow definitions.

## 13. Historical execution boundary

- Current definitions/Runs use current supported semantic contracts.
- Retired historical Run formats remain viewable/read-only where supported.
- Historical decoders may interpret retained snapshots but cannot grant current execution authority or create new provider/tool/repository work.
