# Architecture

This document is a navigation map for the current system. It describes durable component responsibilities, sources of truth, persistence, and trust boundaries. Product behaviour belongs in `specs/`; exact implementation mechanics belong in source, tests, configuration, migrations, workflows, and component/operator documentation.

## System shape

```text
Authorised browser
    |
    v
Cloudflare application / Worker
    - browser session and user authorisation
    - Git-backed definition admission
    - GitHub App authority and scoped credential brokering
    - browser-facing coordination
    |
    +--> configured GitHub repositories
    |       - reusable artifacts and reviewed Advisor knowledge
    |       - non-secret Agent, Workflow, Connection, Tool, and Security Profile definitions
    |
    +--> D1
    |       - application sessions
    |
    +--> KV
    |       - disposable catalogue acceleration
    |
    +--> authenticated ADT Runtime
            - durable Conversation state and Workflow execution
            - PostgreSQL operational state and encrypted credential vault
            - provider, tool, security, and private-service integrations
            - private/homelab infrastructure capabilities needed by execution
            |
            +--> Codex Runner
            |       - isolated model-directed command execution
            |       - separate trusted managed-Git authority
            |
            +--> operator-approved private/external services
                    - provider endpoints, MCP servers, Security Profile services,
                      and other purpose-specific services
```

Independently deployed services may roll at different revisions. Compatibility is established through explicit service contracts rather than matching Git commits.

## Key architectural invariants

These are deliberate top-level design decisions. Changes that conflict with them should be treated as architecture changes and revisited explicitly rather than introduced as local implementation detail.

- **ADT owns its domain semantics.** Workflow/run/policy concepts are product contracts; React Flow, LangGraph, provider SDKs, security SDKs, transports, and deployment platforms are replaceable mechanisms.
- **Keep the public Worker thin.** Cloudflare owns browser authentication, repository admission, GitHub App authority, and browser-facing coordination. Durable execution, long-running work, provider/tool SDKs, and private-network capabilities stay outside it.
- **Runtime is the durable execution and private-service plane.** Runtime owns Workflow operational state, execution recovery, the encrypted provider/tool vault, and integrations that need private or homelab reachability.
- **Private infrastructure authority stays private.** Infrastructure credentials, local-network authority, and service-control capabilities terminate in Runtime or another narrowly scoped trusted private service, never the browser or public Worker.
- **Identities and privileges remain compartmentalised.** User identity, GitHub App authority, Runtime authority, provider/tool credentials, Codex identity, and managed Git authority are distinct and are delegated only for the exact operation that needs them.
- **Git stores reviewed non-secret state; durable databases store operational state.** Git remains reviewable/recoverable configuration and knowledge; PostgreSQL holds Runtime operational state and encrypted credentials; D1 holds browser sessions; KV is disposable acceleration.
- **External side effects are admitted and recorded before later work depends on them.** Durable identities/results are reused; ambiguous outcomes are reconciled rather than blindly repeated.
- **Trust boundaries fail closed.** Missing authority, stale state, incompatible contracts, malformed external data, or uncertain side effects never silently broaden authority or trigger a less-safe fallback.
- **Services evolve independently behind explicit contracts.** Worker, Runtime, Runner, and future private services may deploy separately; compatibility is based on declared capabilities/protocol contracts rather than matching revisions.

Deployment config owns service topology, infrastructure trust, and recovery identities. Runtime and Runner supply standard operating defaults and convention-based mount paths. Repository operators administer permissions and knowledge indexing through ADT, backed by PostgreSQL. Existing Git-backed definitions and reviewable knowledge remain in Git. [ADT configuration reference](docs/adt-configuration.md)

## Major domains

### Artifact Library

- GitHub is authoritative for reusable Markdown artifacts and complete Agent Skill packages.
- The application validates content before exposing it and uses revision-aware mutations so stale or ambiguous writes fail safely.
- Skill releases identify the complete package tree. The Worker publishes package changes atomically with the authorised GitHub App and an exact branch-head condition.
- KV may accelerate catalogue reads but is never authoritative.

Current behaviour: [Current application specification](specs/000-current-application-spec.md). Repository contract: [External artifact repository contract](docs/external-artifact-repository-contract.md).

### Authentication and repository authority

- GitHub OAuth establishes user identity; current repository authority determines whether that user may use ADT.
- Browser sessions are server-controlled and contain no GitHub or application credentials.
- The Worker retains GitHub App signing authority and mints short-lived, repository-scoped credentials for admitted operations.
- Runtime and other execution services receive scoped repository credentials only when the operation requires them.

### Git-backed executable configuration

- Agents, Workflows, provider Connections, Tools, Security Profiles, and presentation layouts use validated non-secret definitions in the configured Git repository.
- Secrets are referenced by stable logical identity and resolved only inside trusted execution boundaries.
- Workflow semantics and visual layout are stored separately; layout cannot alter execution behaviour.

Current Workflow behaviour: [Agent Workflows specification](specs/agent-workflows.md).

### Conversations and durable Workflow execution

- Conversations bind a Git-backed execution target to ordered user messages and Runs. Runtime admits a turn together with its Run and freezes the assembled history at that boundary.
- A launch freezes the validated definitions, effective Agent settings, authorised references, and authority for that Run. Skill grants retain immutable package and repository revisions.
- Runtime reads Skill content through the existing repository credential broker for the exact Run scope. Initial Skill context honours effective tool restrictions and requires a configuration that allows access without exact-call review. Model-directed Skill reads follow native Agent admission, approval, security, and result budgets.
- Conversation branches reference a bounded prefix of immutable exchanges. Soft deletion hides a Conversation while retaining the operational ledger and admitted branch context.
- Alternatives reuse the admitted reference revision and explicit exchange selections. The Worker checks current authority for Git resources and Runtime checks stored conversation, passage, and writing sources. Each new execution receives fresh admission.
- Runtime projects repository-scoped search and notifications from visible content and committed execution events. The provisional response store reconciles against durable attempts, leases, and committed outputs using revisioned snapshots. Its payloads expire independently of the Run, with a payload-free cursor recording removals.
- PostgreSQL is authoritative for editable writing revisions and accepted AI revision proposals. The Run output that originated a draft remains immutable.
- ADT Runtime owns scheduling, recovery, checkpoints, attempts, Workflow interaction requests and responses, tool journals, provider-safety state, and durable run outcomes in PostgreSQL.
- Runtime admits delegates through the originating Agent journal and records their parent, invocation, frozen authority and provider attempt in PostgreSQL. LangGraph receives the Lead Agent's result through its authored activation.
- Native and Codex Agents share the delegation authority and bounded execution-tree lifecycle. The Runner exposes opted-in App Server plan updates and the Runtime stores execution-attributed plans in PostgreSQL.
- Workflow interactions bind the exact request and response to a frozen activation. Tool authorization uses its own exact-call authority.
- Conversation and standalone Run views read the same interaction history. Quotes resolve through that public view, and follow-up form context keeps Workflow-authored field definitions distinct from accepted human values. Displayed output and activity use committed checkpoint and attempt evidence.
- LangGraph sequences the frozen ADT graph. ADT defines and versions the evaluator and structured output contracts.
- Runtime validates final structured Agent responses before durable success. Condition decisions use trusted checkpoint provenance and commit with the activation. The authorised editor test shares the evaluator and processes supplied samples without accessing Run or provider state.
- Provider work with a durable external identity is observed or reconciled. Synchronous or otherwise ambiguous side effects are not automatically repeated.

### Provider connections

- Connections define non-secret provider identity, safe configuration, authentication family, model requirements, and supported capabilities.
- Runtime resolves provider credentials from the encrypted repository-scoped vault for the exact operation.
- Provider discovery, diagnostics, and execution expose only bounded safe results to the Worker.
- Provider-specific capabilities may differ; the provider registry and tests are authoritative for the exact current matrix.
- Ollama Direct reaches the configured private or remote provider endpoint from Runtime. Endpoint identity and credential binding freeze with each Run.
- Ollama Browser uses an authenticated Worker relay and an outbound browser WebSocket. Its SQLite-backed Durable Object coordinates presence and correlated operations with bounded, temporary result handoff. PostgreSQL remains authoritative for the Run and its frozen tab binding.

### Tools and Security Profiles

- Tools are separate from model-provider Connections. MCP is the configurable remote-tool integration currently supported.
- Agent grants define maximum tool authority. Trusted policy, optional human approval, and Security Profiles can narrow that authority but cannot expand it.
- Runtime owns tool discovery/execution and evaluates exact admitted calls. Credentials never enter model-visible schemas or run definitions.
- Unknown external tool outcomes block progression for reconciliation rather than being retried automatically.
- Security Profiles contain non-secret trust configuration in Git; their credentials remain in the Runtime vault.

Operational policy and recovery: [Agent tools and recovery](docs/agent-tools-and-recovery.md).

### Advisor and knowledge

- Advisor filters Conversations to the repository Workflow selected in Runtime settings. Existing conversations keep their targets. Execution authority comes from Git definitions and frozen Run policy.
- Read-only verification Runs use the existing one-Agent Workflow execution path and bounded native evidence tools. Admission freezes the approved proposal revision and observed implementation head, GitHub check and changed-file coverage, and evidence references. PostgreSQL binds the Run to the review and retains generated findings only after a human accepts them against fresh evidence.
- Guided corrections associate each separate Run with a prior managed Run, Runner job, publication block and pull request. Runner prepares the same managed branch at the reviewed head and checks the approved base before executing. The existing publication block updates the trusted pull request. A replacement starts from a reviewed managed base with its own identity.
- Readiness reads and index maintenance share the repository-scoped Runtime index. Only repository knowledge index maintainers can configure semantic indexing or initiate embedding batches. The current Git graph determines lifecycle eligibility and revision applicability before page selection for lexical, hybrid and Git fallback retrieval.
- Definition reconciliation records expected and observed Git revisions and canonical content comparisons. PostgreSQL records observed matching content independently of a direct publication receipt.
- Explicit native read grants and exact-call sensitive approval use the ordinary Agent/tool policy model.
- Workflow-defined response actions persist with the successful execution that produced them. Runtime revalidates action and repository scope when a user opens a proposal.
- Runtime stores drafts, review, implementation associations and verification state. The Worker retains human Git publication authority.
- Git remains authoritative for reviewed knowledge. Runtime indexes are rebuildable projections. Semantic retrieval uses the authorised embedding Connection and the existing PostgreSQL service.
- Evidence cites the producing activation's authorised reads. A separate implementation Run can use the configured managed repository and Codex Runner authority after a human accepts and authorises the request.

Setup and operating guidance is in [Advisor setup](docs/advisor-setup.md).

### Files

- Repository-authorised users can upload, reuse and download versioned binary files. File ownership controls metadata and lifecycle mutations.
- Runtime PostgreSQL owns file identities, extracted representations, lifecycle state and execution references. Private S3-compatible storage owns the original bytes at immutable application-generated keys.
- The Worker authenticates browser requests. Runtime checks scoped authority and owns S3 credentials, transfer integrity and recovery.
- Conversation and Workflow admission freeze exact versions and intended Agent recipients. Selected Agents receive bounded excerpts, authorised native images, or explicitly authorised originals in Codex. File input remains separate from published knowledge and Git-backed Artifacts.
- PostgreSQL fences each upload, recovery and cleanup claim. Retired keys are isolated from newer retries and collected by existing Runtime reconciliation.
- A shared composer and Runtime policy budgets document text and freezes exact extracted ranges in Run provenance. The original file stays intact and available through the signed download route.
- Files are optional for ordinary Runtime and execution operations. Commissioning and recovery are covered in [Object storage operations](docs/object-storage.md).

### ADT Runtime

- Runtime is independently deployed and owns durable Workflow execution plus its supporting PostgreSQL state and key material.
- It hosts execution-heavy provider/tool/security integrations and is the preferred boundary for capabilities that require private-network or homelab access.
- Runtime may control narrowly scoped private infrastructure operations needed for the services it owns, without transferring those infrastructure credentials to Cloudflare or the browser.
- The Worker remains the authority for browser users and broad GitHub App signing; Runtime obtains scoped repository authority through the Worker broker.

Operator contract: [ADT Runtime](adt-runtime/README.md). PostgreSQL operations: [Runtime PostgreSQL](docs/runtime-postgresql.md).

### Codex Runner

- Codex Runner is a separate trust boundary for model-directed command execution.
- In the reference split design, Controller owns admission/control, Executor owns Codex identity and command execution, and Repository Manager alone owns trusted managed-Git state and authenticated Git transport.
- Executor receives verified job resources and model-facing tool schemas. Runtime retains Files storage credentials, external tool credentials, security policy, and durable invocation authority.
- The existing signed Controller connection carries resource transfers and invocation results. Runtime associates each tool proposal with its admitted job and uses the shared approval and execution journal.
- Explicit final deliverables cross back through the Controller to Runtime for validation, idempotent Files registration, and activation provenance.
- Managed publication is explicit and reconciles uncertain mutations rather than replaying them.

Operator/security contract: [Codex Runner](codex-runner/README.md).

## Sources of truth and persistence

| Concern | Primary source of truth |
| --- | --- |
| Product behaviour and stable invariants | `specs/` |
| Repository-wide contributor/Codex rules | `AGENTS.md` and scoped `AGENTS.md` files |
| Repeatable Codex procedures | `.agents/skills/` |
| Artifacts, Skill packages, reviewed knowledge, and non-secret executable configuration | configured GitHub repository |
| Artifact repository layout and metadata | `docs/external-artifact-repository-contract.md` plus validation code |
| Browser sessions | D1 |
| Durable Conversation, Workflow, approval, tool and knowledge operations and encrypted provider/tool credentials | Runtime PostgreSQL plus Runtime key material |
| Catalogue acceleration | KV; Git remains authoritative |
| Workflow sequencing | ADT Runtime using the frozen ADT execution plan and LangGraph |
| Codex identity and model-directed command execution | Codex Runner Executor |
| Managed Git authority | Codex Runner Repository Manager |
| Runner job/idempotency control | Codex Runner Controller |
| Exact toolchain, deployment, release, and protocol mechanics | source, configuration, migrations, scripts, tests, and workflows |

## Recovery characteristics

- Git restores non-secret reviewed configuration and published knowledge.
- Runtime recovery requires PostgreSQL together with its matching protected key material.
- KV catalogue state may be discarded and rebuilt from Git.
- D1 session state is independent from Runtime operational state.
- Codex Runner has separate operator-managed recovery requirements for controller jobs, Codex identity/state, SQLite state, workspaces, and managed repository authority.

## Trust boundaries

- **Browser -> Worker:** all browser input is untrusted; authentication and authorisation remain server-side.
- **Worker -> GitHub:** exact repository target, revision, capability, and mutation intent are validated before short-lived authority is used or brokered.
- **Worker -> Runtime:** requests are authenticated, bounded, compatibility-checked, and scoped to the current user/repository operation.
- **Runtime -> PostgreSQL:** durable transitions are fenced so stale workers cannot commit after losing authority.
- **Runtime -> providers/tools/private services:** destinations and credentials are resolved through explicit configuration and policy; raw external failures do not become trusted application data.
- **Runtime -> Worker Ollama relay:** signed model operations are scoped to an admitted Run and exact browser bridge. The browser can reach only loopback Ollama and receives no Runtime, tool, or repository credentials.
- **Runtime -> Worker GitHub broker:** Runtime requests only the repository capability required for an admitted operation; broad GitHub App signing authority stays in the Worker.
- **Runtime -> Codex Runner:** Runtime owns the authenticated Controller connection over HTTPS or HTTP on a trusted shared Swarm overlay. Browser and Workflow inputs cannot select the destination. The Executor retains Codex identity.
- **Runner Controller -> Executor/Repository Manager:** Controller signs internal authority; execution and Git roles receive verification authority only.
- **Executor -> Repository Manager:** model-directed execution cannot manufacture trusted Git authority.

## Delivery and publication

- One fail-closed impact policy selects relevant verification and production operations.
- Pull-request workflows verify with read-only repository authority; production mutation occurs only from trusted merged source.
- Production images are rebuilt and smoke-tested from immutable merged source rather than promoted from PR artifacts.
- Worker, Runtime, and Runner publication/deployment effects are independently selected and freshness-aware.
- Cross-component ordering is introduced only where components share an explicit production compatibility contract.

Exact path classification, checks, release identifiers, workflow permissions, and recovery mechanics belong in CI configuration and operational documentation.

## Where to look

- Product behaviour: `specs/000-current-application-spec.md`
- Workflow/Agent behaviour: `specs/agent-workflows.md`
- External Git repository contract: `docs/external-artifact-repository-contract.md`
- Runtime operations: `adt-runtime/README.md`, `docs/runtime-postgresql.md`
- Runner operations/security: `codex-runner/README.md`
- Tool approval/recovery: `docs/agent-tools-and-recovery.md`
- Advisor setup: `docs/advisor-setup.md`
- Development/delivery process: `docs/development-workflow.md`

Keep this map focused on durable boundaries. When an implementation detail becomes independently replaceable, prefer linking to its owning component/source rather than adding another mechanism-specific paragraph here.
