# Artifact Toolkit — Current Application Specification

This specification covers current application behaviour. [Architecture](../ARCHITECTURE.md#key-architectural-invariants) defines the system boundaries.

## 1. Purpose and scope

- Artifact Toolkit is a governed Agent orchestration application for reusable AI expertise, interactive work, and durable execution.
- Conversations are the primary interactive surface for Agent and Workflow execution.
- Artifact Library, Files, Workflows, Advisor, Diagnostics, and Settings support that execution model.

## 2. Access and security

- GitHub authentication establishes user identity.
- Application access requires current access to the configured artifact repository and may be narrowed by operator policy and ADT permissions.
- Browser sessions are server-controlled, revocable, and contain no GitHub or application credentials.
- Repository authority is revalidated rather than trusted indefinitely from login.
- Privileged GitHub operations use server-side short-lived, repository-scoped authority limited to the admitted operation.
- Operational roles such as tool approval/reconciliation, policy administration, knowledge maintenance, and permission administration are independently assignable and do not imply one another.
- Grants follow verified GitHub identities and require current repository access. Only infrastructure configuration can change recovery identities.
- Recovery administrators can delegate permission administration and explicitly grant or revoke their own operational permissions. Delegated administrators can manage operational grants for non-administrators. They cannot change their own grants, manage other administrators or delegate administration. See [permission recovery](../docs/adt-configuration.md#repository-permissions-and-recovery).
- User identity, GitHub authority, Runtime authority, provider/tool credentials, Codex identity, and private infrastructure authority remain separate trust domains.
- Browser mutations require same-origin requests and current authorisation where applicable. Return paths stay within ADT and exclude authentication and sign-out routes. Authentication and protected responses use private, no-store caching.
- Protected responses, errors, diagnostics, and reports do not expose credentials, unsafe upstream payloads, private content beyond the authorised view, or internal exception text.

## 3. Artifact Library and Agent Skills

- The library presents validated reusable prompts, snippets, templates, app ideas, and Agent Skills from the configured Git repository.
- Users can search, preview, create, edit, vary and delete artifacts. Copying returns only the reusable Markdown body, without repository metadata.
- Valid artifact Markdown on the canonical branch is active and carries no lifecycle metadata. Variations link to their source and retain its type.
- Users can manage, import and export complete Skill packages. Library operations treat scripts and assets as data and grant no Agent access.
- Writes check the observed path and revision. A Skill update is atomic across the package. Stale or conflicting writes fail, and uncertain outcomes require reconciliation before resubmission.
- Successful writes invalidate cached content. Git history provides recovery. Users can refresh or rebuild the catalogue.
- A failed refresh preserves safe last-known-good content. Temporary outages may serve it marked stale. ADT withholds stale results when access or content validation fails.
- The exact Git layout and metadata contract is [DATA-001](../docs/external-artifact-repository-contract.md).

## 4. Conversations

- Authorised users can start, rename, reopen, organise, and continue Conversations targeting an Agent or Workflow.
- Each new turn gets a freshly admitted Run. Replaying a submission resolves to the same turn and Run. Users can retry an eligible failed Run only on the latest turn, retaining the original input and snapshots.
- A Conversation allows one active turn at a time and preserves failed, cancelled, rejected, waiting, and successful history.
- Branches retain the target and an immutable history prefix. Editing and regeneration start new Runs requiring fresh responses and approvals. ADT retains historical references, exact exchanges and attachments unless explicitly changed, rechecks access and reports unavailable context.
- Organisation preferences are personal. Only the creator can delete a Conversation after active execution ends. Deletion hides it while preserving Run evidence and existing branches. Legacy Conversations without a creator can be archived.
- References, exact exchanges, attachments, and execution overrides are explicit inputs. They provide context but cannot expand execution authority.
- Bounded history identifies summaries, shortened passages and omissions. It preserves the selected decision and accepted typed answers separately from authored options and defaults. Requested exact exchanges must fit in full or be rejected.
- Human Workflow interactions can be answered from the Conversation or Run view and resume the same suspended Run.
- Provisional response content may be shown before durable completion, but committed Run evidence remains authoritative.
- Eligible outputs can be copied, quoted or reviewed. Explicitly configured writing blocks preserve editable revisions separately from immutable Run output; AI edits require human acceptance against the current draft revision.
- Notifications and activity link users back to the durable Run or review request.
- User guidance is in [Using Conversations](../docs/conversations.md).

## 5. Agents and orchestration

- ADT uses one Agent concept across direct execution, authorised Agent teams, and structured Workflows.
- An Agent can define instructions, a provider Connection, supported execution settings, Skills, tools, a Security Profile, and an optional authorised team/planning capability.
- Users can run an Agent directly in a Conversation without authoring a Workflow.
- An Agent may delegate bounded work only to explicitly authorised specialist Agents.
- A structured Workflow can organise Agents with deterministic routing, parallel joins, human interactions, reusable composition, bounded cycles, output selection/display, proposal blocks, and explicit managed publication.
- Workflow semantics remain independent from visual layout.
- Admission freezes Run definitions, execution context and maximum authority. Revocation, current authorisation, mandatory policy and security checks can block subsequent work. See [Agent and Workflow execution](agent-workflows.md#3-admission-snapshots-and-context).

## 6. Files and attachments

- Files is a repository-scoped workspace for uploads, downloads and version history. Owners control metadata, upload recovery, archiving, restoration and deletion.
- Replacement creates an immutable version. Archiving preserves historical access. Files referenced by retained Runs cannot be permanently deleted.
- Original bytes live in configured private object storage while Runtime owns file metadata, provenance, extraction state, and execution references.
- Conversations can attach existing Files or upload new ones where storage is available.
- Run admission records the exact file versions and authorised recipients/modes.
- Supported content may be supplied as bounded extracted text, native image input, or explicitly authorised original files for eligible Codex execution.
- File content is untrusted model input and never expands provider/tool/repository authority.
- Ordinary text-only execution remains available without object storage.
- Operator guidance is in [Object storage](../docs/object-storage.md).

## 7. Advisor and reviewed knowledge

- Advisor uses the shared Conversation/Workflow execution model with a repository-selected Workflow. Selection changes affect new Conversations, not existing targets or Runs. Read-only protection follows the configured execution policy, not the entry point.
- Advisor has no privileged model identity or bypass around ordinary Agent, tool, Security Profile, repository, or Run controls.
- [Read-only Runs](agent-workflows.md#read-only-execution-policy) may investigate evidence and propose knowledge, Artifact or implementation changes. Each review traces to its source output. ADT flags citations it cannot verify against the producing Agent's reads.
- Human acceptance covers only the reviewed revision. Implementation and Git publication each require separate current authority. Generated verification findings require human acceptance against current evidence.
- Git determines published knowledge and supersession. Default retrieval excludes superseded or ambiguous entries. Explicit historical lookup retains provenance.
- Only knowledge index maintainers can configure, refresh or rebuild the semantic index. Older indexing work cannot publish under a superseding configuration. Lexical search remains available if indexing is disabled or degraded.
- Stale or uncertain Git publication is reconciled rather than automatically repeated.
- Guidance is in [Advisor setup](../docs/advisor-setup.md) and [Advisor improvements](../docs/advisor-improvements.md).

## 8. Diagnostics and operational experience

- Authorised users have a protected Diagnostics & maintenance surface for bounded observations of application, repository, Runtime, Runner, storage, retrieval, and deployment health where configured.
- Diagnostics distinguish passive observation, explicit active tests, and state-changing maintenance.
- Automatic observation never silently starts model work or changes canonical repository data.
- Independent component health remains distinguishable rather than collapsing into one opaque status.
- A failed refresh preserves clearly labelled historical evidence rather than presenting it as current.
- Degraded optional capabilities do not invalidate unrelated healthy functionality.
- State-changing actions require current evidence/authority; completion of component maintenance requires fresh confirmation. Uncertain outcomes are reconciled rather than automatically retried.
- Copying a report starts no queries or actions. Reports distinguish missing, stale and current observations, retain timestamps and exclude secrets, prompts, private content, unsafe upstream payloads and internal exceptions.

## 9. Application interface

- Protected areas share consistent responsive navigation across Conversations, Advisor, Workflows/Agents, Files, Artifacts, Diagnostics, and Settings.
- Slow or failed sections do not unnecessarily block unrelated navigation or already-authorised content.
- The application supports persistent light/dark preference and accessible labels, focus, semantic navigation, and non-colour-only status communication.
- User-facing dates/times use local presentation while preserving canonical timestamps where needed.
- Execution history links from user-facing Conversation/Advisor surfaces to the authoritative Run evidence.
- Current configuration and operational permissions are exposed through Settings where they are intended to be administratively mutable.

## 10. Current product boundaries

- Artifact repository setup, external provider/service provisioning, Runtime/Runner/object-storage deployment, and private infrastructure remain operator responsibilities.
- See [ADT configuration](../docs/adt-configuration.md) for deployment settings and [Runtime commissioning](../adt-runtime/README.md#diagnostics-and-commissioning) for operational checks.
