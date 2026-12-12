# Artifact Dev Toolkit

Artifact Dev Toolkit is a governed Agent orchestration platform for reusable AI expertise, interactive work, and durable execution.

## Main capabilities

### Artifact Library and Skills

- Manage reusable prompts, snippets, templates, app ideas, and packaged Agent Skills in GitHub.
- Search, inspect, create, edit, vary, import/export, and safely mutate reviewed repository content.
- Keep reusable expertise versioned and recoverable without granting execution authority by itself.

### Conversations and Files

- Start or continue a Conversation with an Agent or Workflow and reopen its durable history later.
- Attach persistent Files and authorised references, review execution activity, and respond to human interaction requests.
- Keep each turn tied to a durable Run with frozen execution context and authority.

### Agents and orchestration

- Configure reusable Agents with provider Connections, Skills, tools, Security Profiles, execution settings, and optional authorised teams.
- Run an Agent directly, let an Agent delegate bounded work to authorised specialist Agents, or organise Agents in a structured Workflow.
- Use deterministic Workflow controls for routing, joins, human interaction, reusable composition, bounded cycles, and explicit publication.
- Use supported native provider execution through ADT Runtime and isolated Codex execution through Codex Runner.

### Advisor and reviewed knowledge

- Use an ordinary configured Workflow for evidence-backed analysis and proposals.
- Grant only explicit read/execution capabilities.
- Keep model-generated proposals separate from human-reviewed Git publication.

## Product principles

- **One Agent concept, multiple orchestration modes.** Direct Agent execution, authorised Agent teams, and structured Workflows are optional and composable.
- **Admission freezes execution context and maximum authority.** Definitions, resources, references, and authority needed by a Run are resolved at admission; nested execution may narrow but never silently expand them.
- GitHub is authoritative for reusable artifacts, Skills, reviewed knowledge, and Git-backed non-secret executable configuration.
- The Cloudflare Worker stays a thin public control plane for browser authentication, repository admission, GitHub authority, and browser-facing coordination.
- ADT Runtime is the durable execution and private-service plane for operational state, credentials, provider/tool execution, and integrations that need private or homelab access.
- Private infrastructure authority belongs in Runtime or another narrowly scoped trusted private service rather than in the browser or public Worker.
- Codex Runner remains a separate trust boundary for model-directed command execution and managed Git operations.
- ADT owns its domain semantics independently from visual, orchestration, provider, security, and transport frameworks.
- Stale, ambiguous, or potentially duplicate external work fails safely and is reconciled rather than blindly repeated.

## Documentation

| Document | Purpose |
| --- | --- |
| [Repository instructions](AGENTS.md) | Repository-wide contributor/Codex conventions and Skill routing |
| [Architecture](ARCHITECTURE.md) | Top-level invariants, responsibilities, persistence, and trust boundaries |
| [Current application specification](specs/000-current-application-spec.md) | Stable implemented product behaviour |
| [Agent and Workflow specification](specs/agent-workflows.md) | Stable Agent, orchestration, provider, tool, and execution behaviour |
| [Using Conversations](docs/conversations.md) | User guidance for interactive work |
| [Development workflow](docs/development-workflow.md) | Maintainer workflow and repository delivery conventions |
| [External artifact repository contract](docs/external-artifact-repository-contract.md) | Exact Git-backed artifact, Skill, and definition contract |
| [ADT configuration](docs/adt-configuration.md) | Current operator configuration reference |
| [ADT Runtime](adt-runtime/README.md) | Runtime operator contract |
| [Codex Runner](codex-runner/README.md) | Runner security and operations |

## Documentation boundaries

- `ARCHITECTURE.md` owns durable system boundaries and architectural invariants.
- `specs/` owns stable observable product behaviour.
- Contract/reference documents may contain exact externally meaningful formats, values, and configuration.
- User/operator guides contain information needed to perform supported actions.
- Historical incidents, migrations, rollout notes, and design explorations live in clearly marked records rather than current-state docs.
- Source, tests, schemas, migrations, configuration, and workflows remain authoritative for replaceable implementation mechanics.
