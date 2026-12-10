# Artifact Toolkit — Current Application Specification

**Document status:** Baseline specification of implemented application behaviour  
**Scope:** Current behaviour only; not a roadmap or implementation design

## 1. Purpose and scope

- Artifact Toolkit helps authorised users manage reusable work assets stored in GitHub.
- The Artifact Library is the primary reusable-content domain.
- Conversations are the primary interface for interactive Agent and Workflow execution.
- This specification describes stable product behaviour and safety invariants.
- Agent, Workflow, provider, tool, Runtime, and Runner behaviour is specified in [Agent Workflows](agent-workflows.md) and owning component documentation.

## 2. Access and security

- GitHub authentication establishes user identity.
- Application access additionally requires current authority to the configured artifact repository and may be further restricted by operator policy.
- Browser sessions are server-controlled, revocable, and contain no GitHub or application credentials.
- Repository authority is revalidated during a session rather than trusted indefinitely from login.
- Privileged GitHub operations use server-side short-lived, repository-scoped authority limited to the admitted operation.
- User identity, GitHub App authority, provider/tool credentials, Runtime authority, and Codex identity remain separate security boundaries.
- Browser mutations require a same-origin request and a currently authorised session where the operation needs one. JSON APIs require JSON bodies. Sign-out accepts the browser form.
- Authentication redirects stay within ADT and exclude authentication and sign-out destinations as return paths.
- Authentication and protected responses use private, no-store caching. Detailed deployment metadata appears only after application authorisation.
- User-facing errors and diagnostics do not expose credentials, private repository content, unsafe upstream responses, or internal exception text.

- Repository permission assignments follow verified GitHub identities and require current repository access.
- Tool approval, reconciliation, tool policy administration, and knowledge index maintenance are independently assignable. Permission administration does not imply an operational capability.
- Infrastructure-controlled recovery identities can delegate permission administration and explicitly grant or revoke their own operational capabilities. Delegated administrators cannot alter recovery identities or their own permissions.

## 3. Artifact Library

- The library presents validated prompts, snippets, templates, app ideas, and Agent Skills from the configured repository.
- Users can search artifacts by relevant metadata and body text and Skills by name and description.
- Skills contain reusable instructions and a package of supporting resources. Authorised users can create, import, inspect, edit, export, and delete a complete package from the Artifact Library.
- Skill imports support package directories and interoperable uncompressed archives. Archives preserve nested paths, file content, and the executable bit on supported text resources. Folder imports use known or explicitly selected executable permissions.
- Skill management treats scripts and assets as data. Repository permission controls access to these human operations.
- Users can open rendered artifact details and copy the reusable Markdown body without repository metadata.
- Missing artifacts use the normal not-found experience rather than an operational failure.
- Healthy catalogue state remains secondary to the primary content workflow; stale, degraded, or unavailable state is visible when it affects use.

## 4. Artifact creation and mutation

- Artifact Library Markdown has no lifecycle state. Content on the configured canonical branch is active catalogue content.
- Users can create, preview, edit, vary, and delete artifacts.
- Variations are ordinary same-type artifacts linked through `sourceId`.
- Existing mutations use the exact observed source path and revision. A Skill revision identifies the complete package, and a package mutation commits atomically.
- Stale, conflicting, or ambiguous writes fail safely.
- An uncertain mutation is never automatically replayed; the user is told to re-check repository state before resubmitting.
- Successful writes invalidate stale catalogue state.
- Git history is the recovery source for deleted or changed artifact content.

## 5. Repository contract and freshness

- GitHub is authoritative for Artifact Library content.
- Repository content is validated before it becomes active application content.
- Unsupported locations, malformed metadata, duplicate identities, unsafe content, and path/revision conflicts fail closed.
- The application may cache validated catalogue data, but cache state is disposable and tied to repository truth.
- A failed refresh does not discard an otherwise safe last-known-good catalogue.
- Users can request normal refresh and full rebuild where supported.
- The canonical repository contract is [DATA-001](../docs/external-artifact-repository-contract.md).

## 6. Diagnostics and operational experience

- Authorised users have one protected Diagnostics & maintenance surface for bounded operational observations.
- The System overview links to all nine diagnostic sections. Its grouped status tiles reflect the same observations as the detailed sections and remain navigable during progressive loading.
- Needs attention links to the evidence for issues that warrant investigation. Following a link reveals its evidence when the relevant details are collapsed.
- Authentication, Artifact Library, control-plane, Runtime, and Runner results appear as their dependencies complete. Other domains remain usable when an observation fails.
- Core operational health reflects Authentication & access, Artifact Library, Application / control plane, ADT Runtime, and Codex Runner. It remains unconfirmed while required observations are pending. Knowledge Retrieval, Object Storage, and Maintenance have independent statuses.
- Each section presents status and observation freshness before on-demand controls and details. Read-only queries, active tests, and maintenance operations are identified by their purpose.
- Opening Diagnostics automatically observes repository access and catalogue health, Runtime infrastructure and the authorised execution path, essential Runner readiness, and infrastructure freshness.
- Runtime execution-path readiness includes management authentication, PostgreSQL queries, checkpoint reads, repository-scoped Workflow history, and credential broker evidence where supported.
- Execution-path readiness uses current repository authority. Unverified authority limits the available observations.
- A bounded, authorised automatic refresh can repair disposable catalogue data. It reuses validated artifacts whose Git paths and blobs still match and retrieves added or changed files within the automatic budget.
- Diagnostics distinguish automatic budget deferral from a refresh failure. Both retain last-known-good evidence where available. If the budget prevents a complete refresh, users can request an explicit refresh.
- Diagnostics report catalogue freshness from available metadata and indicate whether the complete cached snapshot was verified. A current catalogue can exceed the automatic inspection limit.
- When another request was refreshing the catalogue, Diagnostics show its outcome as pending and label earlier catalogue evidence. Users can check the outcome without starting another refresh.
- Automatic readiness never launches a Workflow, starts model work, or changes canonical repository data.
- Full validation, full catalogue rebuild, advanced or model-executing probes, and maintenance operations require explicit user action.
- Component reachability, authentication, compatibility, storage readiness, provider readiness, and execution readiness remain distinguishable where that distinction affects recovery.
- A failed re-query preserves available historical observations with their original timestamps. The overview identifies historical evidence and unverified checks. Actionable maintenance needs require verified current evidence.
- Knowledge retrieval shows degraded readiness when lexical search is available and semantic indexing is incomplete. Optional unconfigured object storage has its own neutral status. Confirmed failures in configured storage remain actionable.
- Runner readiness, execution controls, and copied reports use the same current control evidence. State-dependent controls require a confirmed latch state. After an uncertain control operation, a fresh observation is required to verify the current latch state.
- Degraded optional detail does not invalidate separately established healthy core functionality.
- Operational failures provide concise safe recovery guidance where possible.
- Authenticated failure feedback can include a bounded cause, the service stage, and a reference that an operator can match to diagnostics.
- Repository validation and authorization observations preserve known GitHub transport, response, and Artifact validation causes within the authenticated scope.
- Mutation feedback distinguishes confirmed pre-admission rejection, definitive failure, completion, and outcomes that require reconciliation.
- A Conversation submission with an unconfirmed outcome retains its original identity for reconciliation.
- Successful responses and error evidence are validated before they change browser operation state.
- Status does not rely on colour alone.
- Every section can copy its technical details, and the page header can copy all nine sections in one report. Copying uses observations already available in the page and never starts a query, test, or operation.
- Technical reports use a versioned contract and preserve each observation’s timestamp and completeness. Pending, unqueried, unavailable, stale, and observed evidence remain distinct.
- Reports allowlist and bound diagnostic fields. When space is limited, they prioritise health, readiness and failure evidence, preserve observation states, timestamps and safe failure classifications, and identify why details were omitted.
- Clipboard contents exclude credentials, prompts, private repository content and paths, raw upstream payloads, and internal exception text.

## 7. Application interface

- Protected pages share persistent navigation for Conversations, Advisor, Workflows, Files, Artifacts, Diagnostics, and Settings.
- Workflow navigation includes runs, definitions, Agents, Connections, Tools, and Security. Advisor navigation includes the knowledge library.
- Desktop navigation supports expanded and icon-only views, keeps child destinations visually grouped, and retains the chosen width. Mobile navigation opens in a dismissible drawer and closes when a destination is selected.
- Page headings and static actions appear while slow sections load when their authorization permits. Section failures preserve access to unrelated results and navigation.
- Application configuration is available in Settings. Personal theme preferences and sign-out are available in the account menu.
- The application supports light and dark themes with persistent user preference.
- Interactive controls expose accessible labels, focus states, and semantic navigation.
- Status and warnings combine text with visual treatment and do not dominate healthy workflows.
- User-facing times use local presentation while preserving canonical timestamps where needed.
- Safe deployment/component identity and freshness may be shown without requiring independent services to share a Git revision.
- Confirmed component maintenance can be presented as an explicit authorised action when the owning service exposes that capability.
- Maintenance completion requires a fresh observation that the targeted component is current.
- Unavailable maintenance or freshness observations never block unrelated application use, and uncertain maintenance outcomes are not automatically retried.

## 8. Agent Workflows

- Artifact Toolkit supports bounded durable Workflow graphs composed of configured Agents and deterministic control blocks.
- Workflows, runs, provider Connections, Tools, Security Profiles, retries, cancellation, approvals, and execution providers form a separate domain from the Artifact Library.
- Workflow execution remains durable, observable, bounded, and safe against accidental duplicate external work.
- Authors can route text or validated structured results with Conditions and test sample expressions in the editor. Runs and Conversations show committed routes and evaluation errors.
- Provider, tool, Runner, and infrastructure credentials remain outside user-authored Workflow definitions.
- Current Workflow behaviour is defined in [Agent Workflows](agent-workflows.md).

## 9. Conversations

- Authorised repository users can start, rename, reopen, and continue Conversations.
- The timeline and bottom-anchored composer share the conversation panel's width. Prose keeps a readable line length, and tables and code can use the wider panel. Long drafts scroll within the editor and can be expanded.
- Desktop history can be resized by dragging its edge or using the keyboard, and collapses to a rail with access to history, new conversations and section shortcuts. The browser remembers the width and expanded state. On narrow screens, history opens from a touch-friendly control.
- Run history is accessible from Conversations history. The Knowledge library and Configure Advisor links are accessible from Advisor history. Shortcuts remain available when history is collapsed.
- Execution settings, reference selection and formatting are available through composer options. Closing the options preserves the draft and selections.
- History searches titles, messages, committed responses, displayed results, recorded interactions, and writing drafts. Results open the matching exchange or section.
- Pins, archived status, categories, and execution preferences are personal within a repository. History shows active or waiting Runs and supports filtering.
- A conversation creator can confirm soft deletion after active execution ends. Legacy Conversations without a recorded creator can be archived. Run evidence and existing branches remain available.
- Branches carry an immutable historical prefix and retain their target. Editing and regeneration launch new Runs from that prefix. Fresh human responses and approvals are required.
- User-selected quotes and resources are frozen at admission and are treated as untrusted context. Edits and regeneration preserve admitted reference revisions and explicit exact-exchange selections by default. An edit can remove or replace selections. ADT rechecks current source access and reports missing historical context, including records that predate saved selections.
- A Conversation keeps its selected Agent or Workflow. Each message starts a distinct durable Run with the latest authorised definitions. Earlier Runs keep their frozen snapshots.
- A Conversation permits one active turn at a time. Replay resolves to the same turn and Run. Eligible retry reuses the latest failed Run and its snapshots.
- An authorised human can respond to a Decision, Input, Edit or Approval request in the Conversation or the underlying Run. The response resumes the suspended Run. Accepted answers and decisions remain visible.
- Eligible response text can appear provisionally before its activation commits. Connected and reconnecting views reconcile interruptions, retries, discarded text, expiry, and committed output against the same durable Run.
- A Conversation can use compatible node-specific model and reasoning overrides and narrow existing tool grants. The Run records its effective settings at admission.
- A writing block is a persistent editable deliverable from an explicitly configured Display Output. Saves and restorations retain history. AI revisions require human acceptance against the same draft revision.
- Notifications persist from durable execution transitions and link to authorised Runs and review requests.
- Display Output sections appear when their activations complete. Follow-up context can include displayed results and human responses from successful or rejected Runs. Structured answers retain their issued field semantics and accepted typed values. Runtime keeps recent and requested exact exchanges within its budget and carries forward a bounded summary. The timeline flags shortened or omitted history.
- Users can quote passages from authorised interaction content, including individually identified options, fields, and answers. Ordinary follow-up context excludes unselected decision options and hidden input context.
- Each turn shows execution status and definition changes. Its Workflow activity header links to the underlying Run whether activity is expanded or collapsed. Expanding activity reveals activations, selected routes, waits and retries.
- Response actions follow the content. They support copying, viewing raw Markdown, and quoting exact passages. The post-response actions also offer Conversation alternatives when eligible.
- Multi-section Workflows scope Markdown and quoting to each section. The Workflow output group can be copied in full from its committed sections at the time of the request. Code blocks can be copied independently. Loaded output and activity history stay accessible as a Run advances.
- Knowledge Proposal actions appear after a successful Run when the source is verified. Repeated visits to a block can produce distinct actions. Optional response actions do not resume suspended execution.
- Standalone Runs remain available in Workflow history and through their original URLs.
- See [Using Conversations](../docs/conversations.md).

## 10. Advisor and knowledge

- Advisor opens the shared Conversations interface filtered to the Workflow saved for the current repository. An unset selection defaults to `advisor`.
- Settings lets authorised users select an existing Workflow and shows its readiness, policy, Agents and Connections. A missing selection remains visible until it is repaired or changed.
- Changes to the selection affect new Advisor conversations. Existing conversations and frozen Runs retain their targets and remain accessible through Conversations.
- Settings checks saved Workflow structure, execution policy, referenced Agents, and known Connection prerequisites. It distinguishes missing, invalid, and unusable configuration from unavailable evidence. Live provider readiness is checked separately.
- Advisor uses the selected Agents and Connections from that Workflow and the same Git-defined execution policy as other entry points. Previously protected Advisor definitions need explicit configuration before they can start new Runs with standard authority.
- An authorised Workflow can use a Knowledge Proposal block to offer later review of a selected output. The Workflow completes independently of the review.
- The action opens an editable proposal with source Run and revision provenance. Approved knowledge lives in Git, while proposals and publication state live in Runtime.
- Each publication requires an authenticated human review and explicit consent for the exact proposal revision. Stale or uncertain publication is never automatically replayed.
- Advisor can compare bounded execution cohorts and retrieve applicable published knowledge. Retrieval identifies lexical and semantic availability, provenance and revision applicability.
- Diagnostics and Advisor Knowledge show PostgreSQL and semantic readiness, embedding configuration and current index progress to authorised readers. Configuring semantic indexing, refreshing, and rebuilding require repository knowledge index maintenance authority.
- The current Git snapshot determines effective knowledge supersession. Default search and future Workflow context omit superseded entries and entries with ambiguous lifecycle. Explicit historical lookup retains Git provenance. Revision applicability is assessed before pagination.
- Execution cohort filters and configuration summaries prefer journaled models and otherwise use the frozen per-node settings, including recorded overrides. Reasoning and verbosity are shown as configured values.
- Recommendations can cite observed evidence. ADT validates references in the producing execution scope and labels unverifiable citations.
- An authorised Workflow can generate Improvement and Artifact Proposals. Reviewers can inspect the source, save revisions and accept an exact revision.
- Accepted proposals require a separate authorised action for implementation or Artifact publication. Implementation attempts and verification results retain their sources and exact reviewed revisions.
- Managed implementation records distinguish initial, correction and replacement attempts. A correction reuses the trusted open managed pull request and Codex task association at its exact reviewed head. A changed baseline requires a new reviewed revision and preserves earlier decisions and Runs.
- Criterion verification can be manual or generated by a read-only verification Run. ADT validates supporting evidence references and requires explicit human acceptance of generated findings. Historical reviews record their observation time, evidence coverage and currentness when rechecked.
- Definition publication reconciliation compares the accepted replacement with current Git. Matching content can confirm the outcome. Retrying a write requires a newly reviewed revision and current authority.
- Sensitive observability reads require exact-call human approval and current authority.
- See [Advisor setup](../docs/advisor-setup.md).

- Knowledge index maintainers can enable or disable semantic indexing and select an authorised embedding Connection and verified model in Settings.
- Incompatible semantic configurations require their own index. Pending work cannot publish vectors under a superseding configuration. Lexical retrieval remains available during changes.

## 11. Files and Conversation attachments

- Files is the repository-scoped workspace for persistent uploads, downloads, categorisation, previews and version history.
- Content replacement creates an immutable version. File owners can recover, retry or discard an unpublished upload. They can archive and restore files or confirm permanent deletion of unreferenced files. Recovery claims are exclusive and expired workers cannot change a newer attempt or a published version.
- Conversations and Advisor share a Markdown composer that preserves supported formatting from pasted content. Pasted images, clipboard files and large plain-text pastes become attachments without submitting the message. Short text pastes stay in the message.
- The attachment menu offers uploads from the device and selection from the Files library in both the ordinary and edit-message composers. Drag and drop is also supported. Attachment progress, failures and review requirements remain visible with the composer options closed.
- Attachment-only messages require a compatible target. Run admission records the exact versions and authorised consumers. Editing and regenerating a turn preserve its attachments unless the author removes or replaces them.
- Agents receive extracted text or supported native images through their authorised Connections. Workflow authors opt individual Agents into attached content. The Advisor starter opts its read-only analysis Agent in. The composer explains known target, provider and model constraints before submission.
- Attached documents share a 96 KiB execution budget. The composer distinguishes original bytes, extracted text and covered text. When automatic coverage is incomplete, the user approves the shortened input or selects a passage. Run provenance records the exact text range, extraction revision and applicable budget.
- The availability of optional object storage does not decide whether ordinary text execution is available.

## 12. Current product boundaries

- Artifact repository configuration, external provider/service provisioning, Runtime/Runner deployment, and private infrastructure remain operator responsibilities.
- The Cloudflare application is intentionally a thin public control plane; durable execution and private-service integration belong in Runtime or another trusted service boundary.
- Operational documentation may prescribe current deployment technologies and recovery procedures without making those mechanics part of this product specification.
- Source, tests, schemas, migrations, configuration, and component documentation remain authoritative for replaceable implementation details.
