# Artifact Toolkit — Current Application Specification

**Document status:** Baseline specification of implemented application behaviour  
**Scope:** Current stable behaviour only; not a roadmap or implementation design

## 1. Purpose and scope

- Artifact Toolkit is a governed Agent orchestration application for reusable AI expertise, interactive work, and durable execution.
- Conversations are the primary interactive surface for Agent and Workflow execution.
- Artifact Library, Files, Workflows, Advisor, Diagnostics, and Settings support that execution model.
- This specification describes stable product behaviour and safety invariants.
- Agent, orchestration, provider, tool, Runtime, and Runner behaviour is specified in [Agent Workflows](agent-workflows.md) and owning operator/contract documentation.

## 2. Access and security

- GitHub authentication establishes user identity.
- Application access additionally requires current authority to the configured artifact repository and may be narrowed by explicit ADT permissions.
- Browser sessions are server-controlled, revocable, and contain no GitHub or application credentials.
- Repository authority is revalidated rather than trusted indefinitely from login.
- Privileged GitHub operations use server-side short-lived, repository-scoped authority limited to the admitted operation.
- Operational roles such as tool approval/reconciliation, policy administration, knowledge maintenance, and permission administration are independently assignable and do not imply one another.
- Infrastructure-controlled recovery administrators can delegate permission administration and manage their own operational grants. Delegated administrators cannot change their own grants, manage other permission administrators, or alter recovery authority. See [permission recovery](../docs/adt-configuration.md#repository-permissions-and-recovery).
- User identity, GitHub authority, Runtime authority, provider/tool credentials, Codex identity, and private infrastructure authority remain separate trust domains.
- Browser mutations require same-origin requests and current authorisation where applicable. Authentication redirects remain within ADT; protected responses use private, no-store caching.
- Protected responses, errors, diagnostics, and reports do not expose credentials, unsafe upstream payloads, private content beyond the authorised view, or internal exception text.

## 3. Artifact Library and Agent Skills

- The library presents validated reusable prompts, snippets, templates, app ideas, and Agent Skills from the configured Git repository.
- Users can search and inspect authorised content and create, edit, vary, or delete artifacts and import/export complete Skill packages. Artifact copying returns reusable Markdown without repository metadata.
- Artifact Markdown has no lifecycle metadata; content on the canonical branch is active. Variations are ordinary same-type artifacts linked to their source.
- A Skill is a versioned package of reusable instructions and supporting resources. Managing a Skill does not itself grant an Agent permission to use it.
- Skill package mutations are atomic at the package revision boundary.
- Artifact and Skill mutations use the exact observed repository state and fail safely on stale, conflicting, or ambiguous writes.
- Successful writes invalidate stale catalogue state; Git history remains the recovery source. Uncertain writes require repository reconciliation before resubmission.
- A failed catalogue refresh retains safe last-known-good content where available; users can request refresh or full rebuild.
- Repository content is validated before becoming active application content.
- The exact Git layout and metadata contract is [DATA-001](../docs/external-artifact-repository-contract.md).

## 4. Conversations

- Authorised users can start, rename, reopen, organise, and continue Conversations targeting an Agent or Workflow.
- Each new turn receives fresh admission and a durable Run identity; replay reuses that identity and eligible retries retain its frozen snapshot. Earlier Runs retain their definitions, resources, references, settings and maximum authority, subject to live mandatory checks.
- A Conversation allows one active turn at a time and preserves failed, cancelled, rejected, waiting, and successful history.
- Users can branch, edit, or regenerate eligible historical exchanges without rewriting the source history. New Runs require fresh human responses and approvals; historical references remain pinned unless explicitly changed and current access is rechecked.
- Conversation organisation preferences are personal. Only the creator can delete a Conversation after active execution ends; retained Runs and branches remain available. Legacy Conversations without a creator can be archived.
- References, exact exchanges, attachments, and execution overrides are explicit inputs. They provide context but cannot expand execution authority.
- Context assembled from earlier exchanges is bounded and identifies when material was summarised, shortened, omitted, or unavailable.
- Human Workflow interactions can be answered from the Conversation or Run view and resume the same suspended Run.
- Provisional response content may be shown before durable completion, but committed Run evidence remains authoritative.
- Eligible outputs can be copied, quoted or reviewed. Explicitly configured writing blocks preserve editable revisions separately from immutable Run output; AI edits require human acceptance against the current draft revision.
- Notifications and activity link users back to the durable Run or review request.
- User guidance is in [Using Conversations](../docs/conversations.md).

## 5. Agents and orchestration

- ADT uses one Agent concept across direct execution, authorised Agent teams, and structured Workflows.
- An Agent can define instructions, a provider Connection, supported execution settings, Skills, tools, a Security Profile, and an optional authorised team/planning capability.
- A direct Agent Conversation is a first-class execution choice; users do not need to author a multi-step Workflow for single-Agent work.
- An Agent may delegate bounded work only to explicitly authorised specialist Agents.
- A structured Workflow can organise Agents with deterministic routing, parallel joins, human interactions, reusable composition, bounded cycles, output selection/display, proposal blocks, and explicit managed publication.
- Workflow semantics remain independent from visual layout.
- A Run freezes its executable definitions, authorised resources and maximum authority at admission. Current authorisation and mandatory policy may restrict execution further; nested execution cannot expand the admitted authority.
- Current Agent/Workflow behaviour is defined in [Agent Workflows](agent-workflows.md).

## 6. Files and attachments

- Files is a repository-scoped workspace for persistent uploaded content with version history and controlled lifecycle operations.
- Replacing file content creates a new immutable version; retained Runs continue to reference their admitted versions.
- Original bytes live in configured private object storage while Runtime owns file metadata, provenance, extraction state, and execution references.
- Conversations can attach existing Files or upload new ones where storage is available.
- Run admission records the exact file versions and authorised recipients/modes.
- Supported content may be supplied as bounded extracted text, native image input, or explicitly authorised original files for eligible Codex execution.
- File content is untrusted model input and never expands provider/tool/repository authority.
- Optional object storage availability does not decide whether ordinary text-only execution is available.
- Operator guidance is in [Object storage](../docs/object-storage.md).

## 7. Advisor and reviewed knowledge

- Advisor uses the shared Conversation/Workflow execution model with a repository-selected Workflow. Selection changes affect new Conversations, not existing targets or Runs. Read-only protection follows the configured execution policy, not the entry point.
- Advisor has no privileged model identity or bypass around ordinary Agent, tool, Security Profile, repository, or Run controls.
- Read-only investigation and verification can use explicitly granted native evidence capabilities.
- Workflows can produce reviewable knowledge, Artifact, or improvement proposals without publishing them automatically.
- Model-generated proposals, human acceptance, implementation execution, verification, and Git publication are separate decisions with separate current authority checks.
- Runtime stores proposal/review/verification operational state and rebuildable retrieval indexes.
- Git remains authoritative for published reviewed knowledge and executable definitions.
- Stale or uncertain Git publication is reconciled rather than automatically repeated.
- Guidance is in [Advisor setup](../docs/advisor-setup.md) and [Advisor improvements](../docs/advisor-improvements.md).

## 8. Diagnostics and operational experience

- Authorised users have a protected Diagnostics & maintenance surface for bounded observations of application, repository, Runtime, Runner, storage, retrieval, and deployment health where configured.
- Diagnostics distinguish passive observation, explicit active tests, and state-changing maintenance.
- Automatic observation never silently starts model work or changes canonical repository data.
- Independent component health remains distinguishable rather than collapsing into one opaque status.
- A failed refresh preserves clearly labelled historical evidence rather than presenting it as current.
- Degraded optional capabilities do not invalidate unrelated healthy functionality; lexical knowledge retrieval remains available when semantic retrieval degrades.
- State-changing actions require current evidence/authority; completion of component maintenance requires fresh confirmation. Uncertain outcomes are reconciled rather than automatically retried.
- Technical reports are bounded, timestamped, safe to copy, and exclude secrets, prompts, unsafe upstream payloads, and internal exception text.

## 9. Application interface

- Protected areas share consistent responsive navigation across Conversations, Advisor, Workflows/Agents, Files, Artifacts, Diagnostics, and Settings.
- Slow or failed sections do not unnecessarily block unrelated navigation or already-authorised content.
- The application supports persistent light/dark preference and accessible labels, focus, semantic navigation, and non-colour-only status communication.
- User-facing dates/times use local presentation while preserving canonical timestamps where needed.
- Execution history links from user-facing Conversation/Advisor surfaces to the authoritative Run evidence.
- Current configuration and operational permissions are exposed through Settings where they are intended to be administratively mutable.

## 10. Current product boundaries

- Artifact repository setup, external provider/service provisioning, Runtime/Runner/object-storage deployment, and private infrastructure remain operator responsibilities.
- The public Cloudflare application is intentionally a thin control plane; durable execution and private-service integration belong in Runtime or another trusted private service.
- Browser-local provider integrations may use a bounded browser/Worker relay, but durable Agent state, admission, tools, and recovery remain Runtime-owned.
- Operational references may contain exact current configuration needed to operate the system; those mechanics are not product invariants.
- Source, tests, schemas, migrations, configuration, and component documentation remain authoritative for replaceable implementation details and current numeric limits.
