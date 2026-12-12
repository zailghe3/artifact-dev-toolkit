# Artifact Toolkit — Agent Workflows Specification

**Document status:** Baseline specification of implemented Agent Workflow behaviour  
**Scope:** Current behaviour only; not a roadmap or implementation design

## 1. Purpose

- Agent Workflows execute bounded graphs of configured Agents and deterministic control blocks.
- ADT owns Workflow semantics, durable execution policy, authority, history, retry/cancellation behaviour, and recorded outcomes.
- Agents perform reasoning and text generation through configured provider Connections.
- Tools, Security Profiles, and Codex execution are distinct authority domains layered onto Agent execution.
- Implementation libraries, storage schemas, wire protocols, exact limits, and deployment mechanics are outside this specification.

## 2. Core concepts

- A **Connection** identifies one supported execution provider and its safe non-secret configuration without exposing private credentials.
- An **Agent** selects a Connection, prompt, supported provider options, and optional Skill, tool, and Security Profile configuration.
- A **Tool grant** defines maximum callable tool authority for an Agent.
- A **Security Profile** can further restrict eligible tool execution; it cannot grant tools or broaden ADT authority.
- A **Workflow** is an ADT-owned semantic graph of versioned blocks and edges.
- A **Workflow layout** is presentation state only and never changes execution semantics.
- A **Conversation** connects a fixed Agent or Workflow target to ordered messages and their Runs.
- A **Run** freezes the validated definitions and authority needed for one execution.
- An **Attempt** records one Agent activation attempt.
- External task or publication identities may be retained where needed to observe or reconcile accepted work safely.

## 3. Workflow definitions

- Current Workflow definitions use the canonical v2 semantic graph.
- Supported semantic behaviour includes Agent execution, deterministic routing, parallel fan-out/Join, human interactions, Select Output, Display Output, reusable Workflow composition, bounded cycles, Knowledge Proposals, and explicit managed GitHub publication.
- Unsupported block contracts, invalid topology, unresolved references, or exceeded execution bounds fail closed before execution.
- Reusable Workflows expand into the parent run rather than creating independent child runs.
- Composition is bounded and rejects missing, cyclic, unexposed, or unsupported dependencies.
- Semantic edges determine execution independently of node ordering and visual placement.
- Layout positions, viewport state, and edge waypoints never alter execution order, topology, handoff, authority, limits, or results.
- Semantic and layout mutations are persisted separately and use revision-aware Git writes.
- Users can find and add supported graphical blocks through a grouped palette and inspect block settings in collapsible cards.
- Collapsing a card retains its values and leaves configuration problems discoverable.
- Authoring/import helpers may transfer safe Workflow semantics and presentation data, but never persist automatically or bypass normal validation.
- Imported drafts cannot overwrite an existing Workflow without going through normal identity and persistence rules.
- Clipboard/authoring formats are documented in [Workflow text authoring](../docs/workflow-text-authoring.md).

### Deterministic routing and structured Agent output

- Condition v1 keeps its original text predicate. Authors can explicitly upgrade a block to Condition v2.
- Condition v2 uses a typed comparison or Boolean expression. It passes incoming text unchanged to exactly one route. Evaluation errors follow the explicitly configured error route or fail the Run.
- A Condition can read parsed current input, verified results from an immediately preceding Join, and expressly selected context. Runtime verifies round membership using scoped execution identities. A Condition sees local authored branch IDs consistently in standalone and reusable Workflows.
- A Condition's logical visit count starts at one and advances on actual graph cycles. Retries and replay preserve the count and committed decision.
- Agent blocks can opt into JSON Schema validation of their final response. Invalid JSON and schema mismatches fail the Agent activation before its output becomes available downstream.
- Select Output passes the exact output of a structurally preceding publishing Agent in the current Run. A cyclic Agent can explicitly select its own earlier published output as reference context.
- The editor can test a Condition with supplied sample data using the production evaluator. A test creates no Run or provider call.
- See [Condition and structured output authoring](../docs/workflow-conditions.md) for syntax, limits, and the reusable quality-review example.

## 4. Run snapshots, handoff, and context

- Launch freezes the complete current Workflow, reusable composition, relevant Agents, connection snapshots, resolved prompt content, and other execution authority needed by the run.
- Later edits affect new runs only.
- A Conversation can target a single Agent through a generated one-block Workflow. Each submitted turn freezes the exact input assembled from the current message and its authorised history.
- Context can include displayed results and accepted human responses from completed exchanges. For Human Decision, it preserves the selected option's ID, title, value and description with separately attributed human guidance. For a Human Input form, it preserves the question, explanation, issued field semantics, selected choice labels, and accepted values. Absent fields remain distinct from empty values, zero, and false. Exact exchanges preserve the supported content, report deliberate exclusions, and fail when that content exceeds the context limit. Older exchanges can contribute to a continuing, bounded summary with recorded provenance.
- Conversation history and summaries are untrusted reference data. They cannot expand tool grants, repository permissions, or approval authority.
- Conversation context enters at Workflow entry. Existing Workflow handoffs and explicitly configured Codex continuation retain their own semantics.
- Snapshots retain safe credential references and validated non-secret configuration, never resolved secret values.
- The first Agent on a path receives the Workflow input; later Agents receive the successful textual output selected by graph execution.
- Handoff text is not implicitly summarised, ranked, rewritten, or interpreted by the framework.
- Agent blocks may publish selected successful text for explicit later reference context without creating a new graph dependency.
- Context selection is frozen with the run and can only use already available successful outputs from the current run/path.
- Reusable Workflow outputs remain part of the parent run and expose their successful terminal text to the parent graph.
- Codex conversation continuation is distinct from Workflow context selection: continuation reuses an eligible prior Codex conversation while graph handoff remains the new turn input.
- Continuation relationships are explicit, frozen, structurally constrained, and never fall back to silently starting a replacement conversation.
- Managed Codex continuation additionally requires the previously validated managed repository/publication association.
- An Advisor correction binds the previous Run, Codex job and managed pull request to the exact reviewed head. The Runner checks the source and approved base revisions before preparing the workspace. A replacement or a reviewed change of baseline uses the proposal lifecycle. [Review Advisor evidence and proposals](../docs/advisor-improvements.md#review-and-implement)

## 5. Durable execution

- ADT Runtime owns the durable Workflow lifecycle and operational state.
- Runtime persists run state, attempts, approvals, checkpoints, provider/tool journals, reconciliation state, settings, and encrypted provider/tool credentials in PostgreSQL.
- A replacement Runtime instance resumes from the same durable state and protected key material rather than relying on process memory.
- LangGraph sequences the frozen ADT execution plan; it does not define ADT's semantic model or authority policy.
- Successful output is persisted before downstream work can depend on it.
- Re-observing already successful work reuses the recorded result rather than repeating it.
- External work with a durable task identity is observed or reconciled instead of recreated.
- Branch failure prevents unsafe new admission and accounts for already-admitted sibling work before a truthful terminal result.
- Terminal runs remain terminal when observed again.
- Runtime, Worker, and other services may roll independently when their explicit compatibility contract permits it.

### Human interaction and display

- Human Decision, Human Input, Human Edit and Approval pause a frozen activation and issue an immutable request to authorised users.
- A response applies to one activation. Each visit in a revision loop issues a new request. One Workflow interaction can be pending per Run.
- Human Decision presents each option's downstream value for review before confirmation and records the offered content and selection. Static options can route using their IDs. Agent-generated options carry data through a fixed continuation.
- Human Edit continues with the exact confirmed text. The incoming text remains part of the original review.
- Approval can approve, route a revision, route rejection, or end the Run with a rejected outcome. Existing Approval versions keep their original behavior.
- Business interactions have no authority over tools, repository writes or publication. Read-only policy remains in force while a Run waits and resumes.
- Human waiting is excluded from active execution duration. Cancellation remains available while waiting.
- Human Input supports versioned declarative forms with typed answers validated against the issued request. Historical text input retains its original output contract.
- Display Output presents committed text, a writing block, or a validated structured visual under an explicit authoring contract. Execution continues with the exact incoming text.
- An Agent's response presentation is independent of context publication. Only eligible user-visible response text is streamed. Presentation reconciles against execution evidence and can expire independently of the Run and its outputs.
- Workflow authors choose which Agent nodes can accept conversation execution overrides. The frozen override cannot broaden authority or execution limits.
- See [Author interactive Workflows](../docs/workflow-interactions.md).

## 6. Retry, ambiguity, and cancellation

- Matching replay requests resolve to existing accepted work where safe; conflicting replay identities fail closed.
- Clearly transient failures may retry only where the current operation contract establishes that replay is safe.
- Ambiguous side-effecting work is never blindly retried.
- Recovery prefers observation, durable provider identity, or explicit reconciliation over duplicate external work.
- Manual retry preserves prior history and is available only when the recorded failure state permits it.
- Cancellation prevents further local progression when it wins durably.
- If an external provider supports cancellation, ADT may request it and continue observing the accepted task.
- Unsupported, incomplete, or uncertain external cancellation is never presented as proof that external work stopped.

## 7. Connections, providers, and credentials

- Agents reference Connections by stable application identity.
- Connection type determines provider execution, authentication family, safe configuration, model requirements, supported Agent options, and execution capabilities.
- Git is authoritative for current non-secret Connection configuration.
- Provider and tool secret values live in the encrypted repository-scoped Runtime vault and are managed through write-only application flows.
- Workflow snapshots may retain safe credential identity/reference and non-secret configuration required for later execution, but never resolved credential values.
- Unsupported authentication lifecycles, missing current configuration, and unavailable required credentials fail closed.
- Connection configuration, credential availability, model/provider readiness, Runtime readiness, and actual execution success are distinct states.
- Provider model availability is established through the supported provider/Runtime commissioning path rather than assumed from one hard-coded model list.
- Current ordinary Workflow provider execution is mediated by ADT Runtime. Codex Runner remains a separate execution boundary.
- Provider capabilities differ. Some providers expose durable asynchronous task identity and cancellation; others are bounded synchronous operations whose ambiguous submission cannot be safely replayed.
- Ollama Direct uses the URL configured in the authorised Connection. Runtime can reach private LAN servers and applies destination validation before sending credentials or inference content.
- Ollama Browser stores a model in the Connection and uses the local Ollama service of an explicitly connected browser tab. Launch requires an active, authorised bridge with the selected model. Each Run freezes the bridge that launched it.
- Browser inference uses the same Runtime model, tool, approval and accounting controls as Direct inference. Closing the tab can interrupt an execution. The same tab can reconnect during a bounded wait for initial dispatch. Runtime records uncertain outcomes when an accepted request loses contact and never repeats them automatically.
- During the bounded handoff, Runtime can retrieve the same completed model response for the original Run, continuation and turn. Runtime acknowledges it only after committing the model response and any tool proposals to the Agent journal. Recovery uses that journal entry to resume without repeating the model turn or its proposals.
- Browser Ollama requires an interactive launch and supports text and tools with completed responses. Native image inputs, background embeddings, and unattended execution require a provider that supports those operations.
- Delegated providers such as Microsoft Work IQ freeze the selected delegated identity/context with the run so execution cannot silently switch to a different account.
- The provider registry, source, and tests are authoritative for the exact current capability matrix and protocol-specific options.

## 8. Agent tools and Security Profiles

- A read-only policy on an Agent, Workflow, or reused Workflow restricts the enclosing Run. A Workflow can explicitly choose standard authority, subject to any read-only declarations from its Agents or reused Workflows. Advisor and Conversations use the same policy.
- Runtime freezes and enforces read-only policy at admission and execution. Read-only Runs permit explicitly granted native ADT reads and reject external tool grants, Codex execution and continuation, and managed publication. Historical Advisor protections remain in force.
- Proposal verification can use a single-Agent, read-only Workflow. Runtime links the verification Run to an accepted proposal revision and observed implementation evidence. Criterion results become accepted findings after a human reviews them against current evidence.
- Read-only Workflows may produce reviewable Improvement and Artifact Proposals. An accepted proposal confers only approval of the exact proposed revision.
- Approval of repository publication or of a separate implementation Run requires its own currently authorised action.
- Knowledge Proposal passes its incoming output through unchanged. Each activation confirmed by the successful execution can expose an independently reviewable response section with stable source provenance. It grants no model publication authority.
- Tool support is an explicit provider capability.
- Tools are a separate configuration domain from provider Connections.
- Artifact Search and native ADT reads are built-in tool capabilities; MCP is the configurable external tool integration.
- Agent grants define maximum tool authority. Workflow block restrictions may narrow grants, require approval, or lower execution budgets but cannot expand them.
- MCP definitions store catalogue and policy data and an HTTPS endpoint without URL credentials, query parameters or fragments. Bearer credentials remain in the Runtime vault.
- New runs freeze the selected non-secret tool contract and credential-binding identity. Later catalogue/server edits affect future runs only.
- Runtime never grants new tool authority by rediscovering tools during Agent execution.
- Tool credentials are resolved only for the exact admitted invocation and are not exposed to the model.
- Trusted policy is independent from ordinary repository write access. Unverified policy changes fail closed at execution boundaries.
- Trusted read-only calls may execute automatically after mandatory checks; unknown, mutating, or sensitive work requires approval unless trusted policy explicitly permits otherwise.
- Human approval identifies one exact frozen invocation, cannot replace arguments, and cannot override a denial or Security Profile restriction.
- Security Profiles contain non-secret trust configuration in Git and separate vault-backed credentials.
- A Security Profile is evaluated after ADT authority/policy and can only further restrict an exact call.
- Missing, unavailable, ambiguous, or negative required security evidence prevents external tool execution.
- Tool proposals, decisions, results, denials, and uncertainty are journaled durably.
- Unknown external tool outcomes block Agent progression for operator reconciliation; timers do not turn uncertainty into permission to re-execute.
- Reconciliation can establish a result, confirmed non-execution, continued uncertainty, or termination without creating a second admitted call.
- Tool and recovery operations remain bounded by run/Agent budgets.
- Detailed policy, approval roles, provider/tool limits, and recovery operations are documented in [Agent tools and recovery](../docs/agent-tools-and-recovery.md).

### Agent Skill consumption

- An Agent's explicit Skill grants identify the maximum catalogue and exact package revisions. Workflow block and execution settings can narrow this catalogue. Execution selections apply to one Agent node.
- Required and explicitly selected Skills load their frozen instructions as untrusted reference context during preparation. Initial loading requires repository read authority, compliance with all effective Skill and tool restrictions, and a configuration that permits access without exact-call approval or security review. ADT rejects conflicting required or selected Skills before model execution.
- Other authorised Skills are discoverable during native execution by name, description, and revision. Model-directed discovery, instruction loading, and bounded text reads use the native Agent journal, exact-call approval and security policy, and execution budgets. Skill content carries no independent authority.
- Run admission freezes the effective catalogue and selections. A later repository change leaves the admitted package revision in use while that immutable revision remains accessible. A new Conversation turn receives fresh admission against the current configuration.
- Missing, changed or invalid references and conflicting selections produce explicit feedback. Native Skill reads support eligible OpenAI Agents, Anthropic and Ollama connections. Eligible split Codex Runner executions provision complete, frozen packages for native Codex discovery or explicit selection.
- Codex can read supporting resources and run packaged scripts within the existing Executor policy. ADT rejects a local Skill catalogue if any provisioned package requires exact-call review, or if effective tool policy denies Skill access.
- Codex activity reports the exact packages made available and the selected Skills. Actual content access requires separate harness evidence. New grants or resource configuration require a fresh Codex execution.
- Conversation and Run activity identify available, required and selected Skills, with recorded discoveries, instruction loads and resource reads by revision. This evidence reports content access and remains independent of task success.
- The Agent tool inspector identifies the exact action, package revision and resource path when applicable, alongside the invocation and activation. It keeps instruction and resource contents private.
- Artifact Search remains restricted to its Markdown artifact namespaces.

### Authorised Agent teams and planning

- An individual Agent, an Agent with an authorised team, and a structured Workflow are optional execution choices. A Workflow Agent block can use a team within its activation.
- A team grant references existing Agents. The Lead Agent chooses whether to delegate and which granted specialist to invite. Workflow blocks and Conversation settings can narrow the grant.
- A Run freezes the reachable Agent definitions, revisions, execution dependencies and restrictions. An invalid, unavailable or cyclic team prevents admission. New Conversation turns use fresh admission.
- A specialist executes its own instructions, connection, Skills, tools and Security Profile. It receives an explicit objective, bounded context and selected File versions within the originating admission's permitted modes.
- The originating Agent's Security Profile and local approval policy govern its request to delegate. The specialist's own profile and local policy govern its calls. Workflow tool restrictions, required approvals and read-only protections apply throughout the execution tree, alongside live authority checks. A grant to delegate confers no publication authority.
- Delegation approval identifies the frozen specialist, objective, exact file versions and resource modes, and the originating invocation. The reviewer can see when supplied task context is withheld. Each subsequent specialist operation follows its own security and approval checks.
- Delegated executions have durable identities attached to the originating Run, generation, activation and attempt. Progress and results survive Runtime replacement. Parent loss, cancellation and terminal Run failure fence new work, cancel pending approvals and initiate provider cleanup. Completed outcomes and uncertain external admissions remain available for review and reconciliation.
- Every activation bounds depth, total delegation and repeated specialist invocations within its own subtree. The Run also bounds aggregate delegation. A specialist receives a reservation from the enclosing resource budget and its own limits also apply. The originating Agent can use a correlated denial or failure to adapt.
- A native Lead can delegate to a supported native or split Codex Agent. A split Codex Lead can delegate to a supported native Agent. A nested request to the already occupied Codex Runner returns a capacity denial, including through a native intermediary.
- File deliverables retain the specialist's execution provenance. An originating Run can access registered deliverables through the existing Files lifecycle.
- Plans and progress are optional. Native Agents can report checklist revisions and Codex plans use App Server plan updates. The activity inspector attributes plans and delegated results to the exact execution. Plan reporting uses the admitted limits and preserves accumulated usage. Checklist status represents reported progress. The tool journal, execution result and Files receipts establish operational outcomes.

## 9. Codex execution boundary

- Codex execution is distinct from ordinary model-provider execution and remains behind independently deployed Codex Runner.
- Artifact Toolkit does not store the Runner's ChatGPT/Codex credential.
- Split mode is the reference security design.
- The **Controller** owns ADT-facing admission, durable job/idempotency control, emergency control, and internal signing authority.
- The **Executor** owns Codex identity and model-directed command execution inside its constrained container.
- The **Repository Manager** alone owns trusted managed-repository Git state and authenticated Git transport.
- Controller-signed internal requests can be verified by Executor and Repository Manager; neither role can mint Controller authority.
- Executor never receives GitHub installation credentials, Controller signing authority, Repository Manager private Git state, or infrastructure restart credentials.
- Executor and Repository Manager use separate network/credential paths.
- Codex identity is intentionally inside the Executor trust boundary; that identity does not grant ADT, GitHub, or infrastructure authority.
- Runner jobs are durably identifiable and protected against duplicate execution.
- Temporary observation failure or Runner replacement does not silently recreate accepted side-effecting work.
- Polling failures retain bounded transport, response, and Runner evidence on the admitted attempt until a verified status resolves the observation failure. Polling keeps using the original task identity.
- Emergency stop and cancellation preserve uncertainty rather than claiming work has stopped without evidence.
- Runner diagnostics preserve the cause of unavailable execution controls and evidence of the SQLite restore and rollback outcomes.
- Codex can invoke explicitly granted ADT and MCP tools through the Runtime journal. Each invocation uses the same policy, approval, security and reconciliation rules as a native Agent invocation.
- Human approval pauses the existing Codex turn’s active execution budget. A Controller restart preserves the remaining allowance.
- Losing the Codex turn closes unadmitted calls and pending approvals. The original admission and authoritative result remain available in the Run’s tool journal. An operator can reconcile an uncertain call even after the Run ends. Reconciliation of a lost turn does not resume the model or repeat the call.
- Configured Codex deliverable collection submits only files explicitly placed in the designated final-output directory. Registered files retain Run, activation and Codex job provenance and appear separately from textual output.
- Model completion and deliverable registration have independent outcomes. The Run shows partial registration and unavailable deliveries. A repository operator can recover a retained delivery for its original attempt after the Run ends. Recovery reuses the verified delivery manifest and existing Files identities.
- Registered deliverables stay available while Runner cleanup is pending. Repository operators can find affected Runs in Workflow history and retry acknowledgement of the original delivery after the Run ends.

- Detailed deployment, storage, network, and recovery behaviour belongs in [Codex Runner](../codex-runner/README.md).

## 10. Runner workspaces and managed Git publication

- Ordinary Runner environments are operator-provisioned private workspaces referenced by safe application-visible identity.
- Ordinary workspaces may retain changes between jobs, but ordinary Workflow jobs do not automatically gain Git publication authority.
- Managed repository environments separately bind a trusted repository and base branch.
- Executor sees the task workspace; Repository Manager retains trusted Git control state, publication state, and credentialed remote authority.
- Workspace diagnostics show local checkout state. For managed environments, they also show the configured repository, base branch, and environment readiness.
- Managed task worktrees are prepared on demand. Workspace root Git observations describe only the root, which may be a normal directory.
- Managed repository identity comes from trusted configuration and frozen run context rather than model-selected remotes or credentials.
- Artifact and managed code repositories may be different; authority for one is never silently reused for the other.
- Short-lived GitHub credentials may transit the trusted Runtime/Controller/Repository Manager path for the exact admitted operation, but never enter Executor or durable Runner task state.
- The explicit **Publish GitHub PR** block is the only normal Workflow operation that requests managed publication.
- Publication may create or update the one validated ADT-managed pull request associated with its task. It does not merge, force-push, or adopt arbitrary model-selected branches/remotes.
- Empty new managed work does not create a meaningless publication.
- Continuation may use only the previously validated managed association.
- Ambiguous publication is reconciled against the same durable task/association rather than creating another branch, push, or pull request.

## 11. Observability and operational safety

- Workflow/run state is visible to authorised users without exposing credentials or unrestricted private execution content.
- Failures preserve bounded safe categories and correlation evidence sufficient to distinguish relevant application, Runtime, provider, tool, and Runner boundaries.
- Safe diagnostics never make raw external payloads, prompts, credentials, private paths, or arbitrary exception text authoritative application data.
- Workflow scheduler diagnostics can retain the first and latest specific causes across recovery attempts, including when the scheduler category stays the same.
- Scheduler diagnostics distinguish failures in local checkpoint and graph-node processing from remote transport and response failures. Approved Advisor reads include safe causes and omit operator request references.
- Signed Runtime readiness reports bounded PostgreSQL and response validation causes. The request reference is derived from the signed nonce. An unsuccessful readiness probe occurs before Agent dispatch.
- An invalid saved Agent result is recorded against the exact attempt for recovery. The completed journal remains available and the provider request is not repeated.
- Managed pull-request publication retains an unconfirmed outcome when a verified branch write is followed by an unsuccessful credential operation or an unverified pull-request result.
- Authenticated Workflow and Conversation views can retrieve bounded Agent failure evidence associated with the exact attempt. Advisor receives safe causes and timing while operator views retain incident references.
- Cancellation and managed publication retain the known cause and any remaining uncertainty about external work.
- Operational Runner diagnostics distinguish the observed execution result from the ability to persist it. Persisted evidence remains available after restart.
- Credential compensation reports a failed or unconfirmed restoration alongside the original cause.
- Lexical knowledge retrieval remains available when semantic retrieval degrades. The selected Workflow context retains the observed cause without adding it to the Agent prompt.
- Failed provider verification leaves credential configuration unverified when the saved state cannot be established.
- Provider-side failure is not presented as application authorisation failure when the distinction is known.
- Runtime storage/readiness, provider readiness, tool readiness, Security Profile readiness, and Runner readiness remain independently observable where useful.
- Sensitive native ADT observability reads require an explicit grant and exact-call human approval.
- Native read tools remain repository-scoped, bounded, and unable to mutate, approve, retry, reconcile, or publish.
- Parallelism, cycles, composition, approvals, model/tool budgets, and external calls remain bounded.
- There is no Workflow scripting language, implicit autonomous Agent routing, scheduled autonomous execution, or automatic production promotion of Workflow definitions.
- Non-managed Codex jobs do not publish Git commits or pull requests.

## 12. Historical run boundary

- Current definitions use semantic v2 graphs and current runs use the current execution contract.
- Retired historical run formats remain viewable but read-only.
- Historical runs cannot create new provider, tool, approval, credential, or repository work.
- Historical decoders may interpret immutable persisted snapshots but never grant current execution authority.

## Attached file context

- Users can explicitly grant original-file access for eligible Codex recipients. A passage selection authorises only that passage. Workflows control which Agent blocks receive attachments.
- Original workspace copies retain the admitted version and checksum. ADT applies transfer limits and validates paths and content on both sides of the transfer.

- Workflow authors explicitly opt individual Agent blocks into attached files. Other blocks receive the normal Workflow inputs and outputs.
- Admission preserves the exact file versions, authorised consumers and consumption modes. Retrieved file content is untrusted model input.
- Text execution shares 96 KiB across attached documents, counting JSON text escaping. The document context and the existing Agent input together must fit within 256 KiB. The composer shows automatic coverage and requires approval or an explicit passage when automatic coverage is shortened.
- Run provenance freezes the exact UTF-8 range, text checksum, extraction revision and budget. Retained versions and ranges provide the same content on retries and regeneration, including for archived versions. Compatible multimodal execution can receive native images. Runtime validates each authorised Agent and model before admission.
