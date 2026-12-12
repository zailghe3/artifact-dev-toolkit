# Architecture

This document owns ADT's durable architectural invariants, major responsibilities, sources of truth, persistence, and trust boundaries. Product behaviour belongs in `specs/`; exact mechanics belong in source, tests, contracts, configuration, and operator documentation.

## System shape

```text
Authorised browser
    |
    v
Cloudflare application / Worker
    - browser session and user/repository authorisation
    - Git-backed definition admission
    - GitHub App authority and scoped credential brokering
    - browser-facing coordination and bounded browser relays
    |
    +--> configured GitHub repositories
    |       - reusable artifacts and Agent Skills
    |       - reviewed knowledge
    |       - non-secret Agent, Workflow, Connection, Tool and Security Profile definitions
    |
    +--> D1
    |       - browser sessions
    |
    +--> KV
    |       - disposable catalogue acceleration
    |
    +--> authenticated ADT Runtime
            - durable application/execution operational state
            - PostgreSQL and encrypted credential vault
            - Agent/Workflow execution, providers, tools and private-service integrations
            |
            +--> private object storage
            +--> Codex Runner
            |       - isolated model-directed command execution
            |       - separate trusted managed-Git authority
            |
            +--> operator-approved private/external services
```

Services may deploy independently. Compatibility is established through explicit capabilities/contracts rather than matching Git revisions.

## Key architectural invariants

These are deliberate top-level decisions. A task may intentionally change them, but a local implementation must not silently redefine them.

- **ADT owns its domain semantics.** Agents, Runs, Workflows, authority, approvals, durable outcomes, and reviewed knowledge are ADT contracts; UI frameworks, orchestration libraries, provider SDKs, security SDKs, transports, and deployment platforms are replaceable mechanisms.
- **One Agent concept, multiple orchestration modes.** An Agent can execute directly, organise an explicitly authorised team, or participate in a structured Workflow. These modes are optional, composable, and do not create separate Agent product types.
- **Admission freezes execution context and maximum authority.** Each Run pins its definitions, settings, resources and references. Later edits cannot expand that authority, even through delegation or reuse. Current authorisation, revocations, mandatory policy and security checks can narrow or block subsequent work in the same Run.
- **Keep the public Worker thin.** Cloudflare owns browser authentication, repository admission, GitHub App authority, and browser-facing coordination. Durable execution, long-running work, provider/tool SDKs, and private-network capabilities stay outside it.
- **Runtime is the durable execution and private-service plane.** Runtime owns durable application/execution operational state, recovery, the encrypted provider/tool vault, and integrations that need private or homelab reachability.
- **Private infrastructure authority stays private.** Runtime or another trusted private service retains infrastructure credentials and service control. The public Worker and browser gain no general infrastructure access. An authorised browser may relay only the admitted operations to its local provider.
- **Identities and privileges remain compartmentalised.** User identity, GitHub App authority, Runtime authority, provider/tool credentials, Codex identity, managed Git authority, and infrastructure authority remain distinct and are delegated only for the operation that needs them.
- **Git stores reviewed non-secret state; durable stores hold operational state.** Git remains reviewable/recoverable configuration and knowledge; Runtime PostgreSQL holds operational state and encrypted credentials; D1 holds browser sessions; object storage holds file bytes; KV is disposable acceleration.
- **External side effects are admitted and recorded before later work depends on them.** Durable identities/results are reused; ambiguous outcomes are reconciled rather than blindly repeated.
- **Trust boundaries fail closed.** Missing authority, stale state, incompatible contracts, malformed external data, or uncertain side effects never silently broaden authority or trigger a less-safe fallback.
- **Services evolve independently behind explicit contracts.** Worker, Runtime, Runner, storage, and future private services may deploy separately when their declared compatibility permits it.

## Major domains

### Artifact Library and Agent Skills

- GitHub is authoritative for reusable Markdown artifacts and complete Agent Skill packages.
- Repository content is validated before it becomes active ADT content.
- Mutations are revision-aware and fail safely on stale or ambiguous state.
- Skills provide reusable expertise/resources but grant no execution authority by themselves.
- KV may accelerate catalogue reads but is never authoritative.

Current behaviour: [Current application specification](specs/000-current-application-spec.md). Exact repository contract: [External artifact repository contract](docs/external-artifact-repository-contract.md).

### Authentication and repository authority

- GitHub authentication establishes user identity; current configured-repository access and ADT permissions establish application authority.
- Browser sessions are server-controlled and contain no GitHub or application credentials.
- The Worker retains GitHub App signing authority and mints/brokers short-lived repository-scoped credentials only for admitted operations.
- Operational permissions are explicit and do not imply one another.

### Agents, definitions, and orchestration

- Agents, Workflows, Connections, Tools, Security Profiles, and presentation layout use validated non-secret Git-backed definitions.
- An Agent owns its role/instructions, execution provider/settings, Skills, tools, Security Profile, and optional authorised team/planning capabilities.
- Direct Agent execution, authorised delegation, and structured Workflow orchestration use the same Run, admission, authority, durability, and evidence model.
- Workflow semantics are separate from visual layout. LangGraph may sequence the frozen graph but does not define ADT's product model.
- Deterministic routing, human interactions, reusable composition, and structured output are versioned ADT contracts rather than framework behaviour.

Current behaviour: [Agent and Workflow specification](specs/agent-workflows.md).

### Conversations, Runs, and Files

- Conversations bind an Agent or Workflow target to ordered user turns and their durable Runs.
- Runtime admits a new turn and its Run together, including the assembled context. Replaying the submission cannot create a second Run.
- Branching, editing, regeneration, references, attachments, and execution overrides create or narrow execution context without rewriting historical Runs.
- Runtime PostgreSQL owns Conversation/Run operational state, interactions, writing revisions, notifications, and execution evidence.
- File metadata, lifecycle, extraction/provenance, and execution references live in Runtime operational state; private object storage owns original bytes.
- File/reference content is untrusted model input and grants no additional authority.

User guidance: [Using Conversations](docs/conversations.md). Storage operations: [Object storage](docs/object-storage.md).

### Provider connections

- Connections define provider identity, safe non-secret configuration, authentication family, model requirements, and supported capabilities.
- Runtime resolves provider credentials for the exact admitted operation and normally owns provider communication.
- Provider capabilities differ; the provider registry/source/tests own the exact current matrix.
- Private endpoints may be reached from Runtime when explicitly configured and allowed.
- Browser-local Ollama is a bounded exception to the normal network path: the Worker/browser relay transports correlated local-model operations, while Runtime remains authoritative for admission, Agent state, tools, durable results, and recovery. There is no silent fallback to another provider path.

Provider setup belongs in the relevant Connection UI and [Runtime operator guide](adt-runtime/README.md).

### Tools and Security Profiles

- Tool grants define an Agent's maximum callable authority.
- Workflow/execution restrictions, trusted policy, human approval, and Security Profiles may narrow authority but cannot expand it.
- Runtime owns tool admission/execution and resolves credentials only for the exact admitted call.
- Tool/Skill content and external results are untrusted data, not authority.
- Unknown side-effect outcomes block progression for reconciliation rather than being retried automatically.

Policy/recovery guidance: [Agent tools and recovery](docs/agent-tools-and-recovery.md).

### Advisor and reviewed knowledge

- Advisor is a configured Conversation/Workflow use case rather than a privileged execution engine.
- It uses the ordinary Agent/Workflow authority model, including read-only execution where configured.
- Runtime owns proposal/review/verification operational state and rebuildable knowledge-search projections.
- Git remains authoritative for published reviewed knowledge and executable definitions.
- Model-generated proposals do not publish themselves. Human acceptance, implementation, verification, and Git publication remain separate authorised decisions.

Guidance: [Advisor setup](docs/advisor-setup.md) and [Advisor improvements](docs/advisor-improvements.md).

### ADT Runtime

- Runtime is independently deployed and owns durable application/execution operational state plus its PostgreSQL/key material.
- It hosts execution-heavy provider/tool/security integrations and is the preferred boundary for capabilities requiring private/homelab access.
- It can coordinate narrowly scoped private infrastructure operations without transferring broad infrastructure credentials to Cloudflare or the browser.
- Broad GitHub App signing remains in the Worker; Runtime obtains scoped repository authority through the Worker broker.

Operator contract: [ADT Runtime](adt-runtime/README.md). Current configuration: [ADT configuration](docs/adt-configuration.md).

### Codex Runner

- Codex Runner is a separate trust boundary for model-directed command execution.
- Controller owns admission/control, Executor owns Codex identity and command execution, and Repository Manager owns trusted managed-Git state and authenticated Git transport.
- Executor receives only admitted resources/tool schemas; Runtime retains ADT tool credentials, security policy, and durable invocation authority.
- Managed publication is explicit and reconciles uncertain mutations rather than replaying them.

Operator/security contract: [Codex Runner](codex-runner/README.md).

## Sources of truth and persistence

| Concern | Primary source of truth |
| --- | --- |
| Top-level architectural invariants | `ARCHITECTURE.md` |
| Product behaviour and stable invariants | `specs/` |
| Repository-wide contributor/Codex rules | `AGENTS.md` and scoped instructions |
| Repeatable Codex procedures | `.agents/skills/` |
| Artifacts, Skills, reviewed knowledge, and non-secret executable definitions | configured GitHub repository |
| Browser sessions | D1 |
| Durable Conversation/Run/Workflow/tool/Advisor/file operational metadata and encrypted provider/tool credentials | Runtime PostgreSQL plus Runtime key material |
| Original persistent file bytes | configured private object storage |
| Catalogue acceleration | KV; Git remains authoritative |
| Codex identity and model-directed command execution | Codex Runner Executor |
| Managed Git authority | Codex Runner Repository Manager |
| Exact implementation, protocol, deployment, release, and limit mechanics | source, schemas, migrations, configuration, tests, and workflows |

## Recovery characteristics

- Git restores reviewed non-secret configuration and published knowledge.
- Runtime recovery requires PostgreSQL together with matching protected Runtime key material.
- Object storage recovery must preserve original bytes together with their Runtime metadata/provenance.
- KV can be discarded and rebuilt from Git.
- D1 browser sessions are independent from Runtime operational state.
- Codex Runner has separate operator-managed recovery requirements for its control state, Codex identity, workspaces, and managed repositories.

## Trust boundaries

- **Browser -> Worker:** browser input is untrusted; authentication and authorisation remain server-side.
- **Worker -> GitHub:** repository target, revision, capability, and mutation intent are validated before authority is used or brokered.
- **Worker -> Runtime:** requests are authenticated, scoped, bounded, and compatibility-checked.
- **Browser-local provider relay:** Browser Ollama binds inference to the authorised tab and Run. The tab contacts loopback Ollama and receives no Runtime, tool or repository credentials.
- **Runtime -> PostgreSQL/object storage:** durable transitions are fenced; stale owners cannot commit over newer authority.
- **Runtime -> providers/tools/private services:** destinations and credentials come from admitted configuration/policy; raw external responses do not become trusted application authority.
- **Runtime -> Worker GitHub broker:** Runtime requests only repository capability required for the admitted operation.
- **Runtime -> Codex Runner:** Runtime requests bounded operations at an operator-configured destination. Browser and Workflow inputs cannot redirect them. Codex identity stays with the Runner.
- **Runner roles:** model-directed execution cannot manufacture Controller or managed-Git authority.

## Delivery and publication

- One fail-closed impact policy selects relevant verification and production operations.
- Pull-request workflows verify without production mutation authority.
- Production artifacts are rebuilt from trusted immutable merged source rather than promoted from PR artifacts.
- Worker, Runtime, Runner, and related service effects remain independently selectable and freshness-aware.
- Cross-component ordering is introduced only where an explicit compatibility contract requires it.

Exact path classification, checks, release identifiers, workflow permissions, and recovery mechanics belong in CI/configuration and operator documentation.

## Where to look

- Stable product behaviour: `specs/000-current-application-spec.md`
- Agent/orchestration behaviour: `specs/agent-workflows.md`
- Git repository contract: `docs/external-artifact-repository-contract.md`
- Conversation use: `docs/conversations.md`
- Runtime/configuration: `adt-runtime/README.md`, `docs/adt-configuration.md`
- File storage: `docs/object-storage.md`
- Runner: `codex-runner/README.md`
- Tool approval/recovery: `docs/agent-tools-and-recovery.md`
- Advisor: `docs/advisor-setup.md`, `docs/advisor-improvements.md`
