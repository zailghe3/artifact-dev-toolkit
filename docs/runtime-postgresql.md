# PostgreSQL operations for ADT Runtime

ADT Runtime uses PostgreSQL for durable Conversations, Workflows, and their operational state and a separate persistent key directory for its encrypted vault/wrapping identity. The database and matching key material form one recovery set. Deployments using Files also need the matching [S3 objects and metadata](object-storage.md#recover-and-migrate).

The completed D1-to-PostgreSQL migration is preserved in [PostgreSQL cutover history](runtime-postgresql-cutover.md); it is not part of normal current operation.

## Prepare the stack

Use [the standalone Runtime/PostgreSQL stack](../adt-runtime/docker-stack.example.yml) when Runtime owns a dedicated PostgreSQL service, or [the Runtime-only stack](../adt-runtime/docker-stack.existing-postgres.example.yml) when PostgreSQL is operated separately.

Current deployment invariants:

- PostgreSQL stays on a private network and is not published directly to the Internet.
- Runtime uses a dedicated non-superuser database role with the privileges required to own and migrate its application schema.
- PostgreSQL data and Runtime key material use separate persistent storage.
- The Runtime key directory is writable only by the Runtime service identity and supports durable atomic filesystem operations.
- Runtime receives only the service credentials it needs: Worker/Runtime authentication, PostgreSQL access, and Codex Runner service credentials where Runner integration is enabled.
- Delegated tool-policy roles are configured explicitly; repository access alone does not imply policy-administrator, approver, or reconciliation authority.
- Private provider/tool/infrastructure services remain reachable from the Runtime/private-service boundary rather than being exposed to the Cloudflare Worker.

When using the direct Runner connection, provision the encrypted private overlay before deploying either stack. [Runtime-to-Runner Swarm setup](runtime-runner-swarm.md)

The committed stack examples remain authoritative for exact variable names, secret mounts, storage drivers, healthchecks, network names, and resource settings.

## Deploy and verify

- Deploy an immutable published Runtime image when performing an explicit production rollout; keep PostgreSQL and the Runtime key export attached to the intended service.
- Runtime readiness requires a working database connection, compatible schema, and matching key material.
- Open **Diagnostics & maintenance** to check Runtime service compatibility, management and storage, and scoped GitHub broker evidence.
- Verify that Conversation history and the saved Codex environment list load in an authorised repository session.
- Verify a representative durable Workflow operation after infrastructure changes, including persistence across a Runtime restart where practical.
- Verify provider/tool/Runner integrations separately; one healthy dependency does not prove another is ready.

Normal Worker deployment and Runtime image publication are controlled by the trusted repository delivery workflows. Operator deployment of the homelab Runtime/private infrastructure remains separate.

### Deploy failure diagnostics

Roll out Runtime before the Worker that consumes the new evidence. Runtime applies the [Workflow operation diagnostics migration](../adt-runtime/migrations/0020_workflow_operation_diagnostics.sql) during initialization. Its new fields accept historical records with no saved cause. Advisor and authenticated operator views apply separate disclosure rules to the stored evidence.

The scheduler stores its optional checkpoint, graph-node, and broker evidence in the existing Workflow orchestration record. Runs recorded before the additional fields remain readable.

Use a Runtime build that recognizes the applied migration ledger for rollback. Keep the matching PostgreSQL and Runtime-key recovery set available.

### Deploy Conversations

- Roll out a Runtime image with the Conversation and response-section migrations before deploying the Conversation Worker routes. Runtime applies the migrations during startup using its existing PostgreSQL role.
- Keep the PostgreSQL volume and matching key directory attached. Existing Runs and knowledge proposals are preserved. Preview response actions are available when the completed checkpoint verifies their execution.
- A Worker can be rolled back independently. Runtime rollback requires a build that understands the applied migration ledger or a restore of the matching pre-upgrade database and keys.

### Deploy interactive Workflows

1. Back up the PostgreSQL database and matching Runtime keys.
2. Roll out a compatible Runtime image. Runtime applies [the Workflow interaction migration](../adt-runtime/migrations/0008_workflow_interactions.sql) during startup. Existing Approval records and suspended Runs retain their original contract.
3. Verify Runtime readiness and load an existing Conversation. Deploy the matching Worker before authoring new interaction blocks. An early Worker rollout requests a Runtime update when launching those definitions.
4. Run a test Workflow, record a response, restart Runtime, and verify that the same Run resumes. Confirm that Display Output appears while execution is still active.

For recovery, keep the database and keys together. Use a Runtime build that supports the applied migrations and a Worker that understands the rejected Run status. Restore a matched pre-upgrade backup when the goal is to restore the earlier operational state.

## Deploy the conversation workspace

1. Back up the PostgreSQL database and matching Runtime keys.
2. Deploy the Runtime image with the conversation workspace migrations. Runtime applies the schema changes, indexes committed conversation content and issued forms, and retains the existing execution ledger.
3. Verify Runtime readiness and an existing conversation. Deploy the corresponding Worker once Runtime can serve workspace and response updates.
4. Commission one streaming provider and a Workflow with a structured form and writing block. Check that an open conversation reconciles interrupted responses after a Runtime restart and that reconnecting shows the same state. Check that a form answer can be quoted and retains its field meaning in follow-up context.

Use polling when a browser or proxy cannot keep an event stream open. Runtime prunes provisional response payloads after 24 hours and retains a payload-free revision marker so returning clients can clear expired text. It prunes notifications after 45 days. Historical Runs without a recorded initiator do not generate personal completion notifications.

Current streaming supports eligible OpenAI Agents, Anthropic Messages, and Ollama Runtime requests. Journaled OpenAI Chat Completions can stream before a tool cycle. Completed output remains available on other execution paths, including legacy background OpenAI Responses and Codex Runner.

For recovery, roll back the Worker first. Keep the migrated schema on a compatible Runtime build. An earlier Runtime that cannot recognise the migration ledger requires a matched database and key restore.

## Diagnose Workflow management

When Workflow history or management operations fail:

1. Open **Diagnostics & maintenance** and check Runtime readiness and expected release compatibility.
2. Inspect the automatic management and storage results. Use **Refresh observation** to retry after addressing a prerequisite.
3. Retry the affected Workflow history view in the same authorised session.
4. Use the safe correlation identifiers from the technical report to match Worker and Runtime structured logs.
5. Diagnose Runner or provider readiness independently when the failure belongs to those boundaries.

Diagnostics report bounded status/evidence only. Raw SQL, credentials, Workflow content, upstream bodies, and internal exception text are not diagnostic output.

### Diagnose settings requests

For a Codex environment settings error, match the request ID from the API response to the Worker and Runtime settings logs. Use the logged stage and classification to locate the failure in ingress routing, signed authentication, replay protection, PostgreSQL access, or response validation. Management and settings use separate signed endpoints, so confirm that ingress routes the settings endpoint when management succeeds and settings report a routing failure.

## Recover from a Runtime/PostgreSQL issue

- Stop or pause new execution before a recovery that may change database/key state.
- Preserve the current PostgreSQL data and matching Runtime key directory before attempting repair.
- Roll back Runtime only to a version compatible with the retained schema and service contract.
- Audit ambiguous external provider/tool/Runner work before retrying affected Workflow operations.
- Restore database and keys as a matched pair; a database with unrelated key material must fail closed.
- After recovery, verify authenticated readiness, Workflow history, one durable execution path, and the external integrations relevant to the incident.

Browser sessions remain in D1 and catalogue acceleration remains in KV; neither substitutes for Runtime PostgreSQL recovery.

## Runtime keys and backups

- Runtime generates and persists the vault root and wrapping-key material in its protected key directory.
- Runtime pins key identity to its database state and refuses to start when the required key material is missing or inconsistent.
- Vault encryption is repository-scoped and versioned so credential rotation does not require rewriting unrelated operational history.
- Back up the Runtime schema with PostgreSQL-native tools and back up the matching key directory separately under one recovery identifier.
- Restore into an isolated environment first, verify the key/database pair and authenticated Runtime readiness, then switch production traffic deliberately.
- Keep backup storage and access independent from the running Runtime service where practical.

For a disposable PostgreSQL integration check, use the Runtime build plus `adt-runtime/scripts/test-postgres.sh`. Exact backup commands, schema names, role names, and migration mechanics remain authoritative in the committed stack/migration/test tooling.

## Secret and authority ownership

| Value / authority | Owner and purpose |
| --- | --- |
| GitHub App signing/OAuth secrets | Cloudflare Worker; user/repository admission and scoped GitHub authority |
| Worker/Runtime shared service secret | Worker and Runtime only; authenticates their service boundary |
| PostgreSQL application credential | Runtime; access to its operational database |
| Runtime key directory | Runtime; encrypted vault and wrapping identity |
| Provider, MCP, Work IQ, and Security Profile credentials | Runtime encrypted repository-scoped vault |
| Codex Runner service credentials | Runtime; bounded access to the independently trusted Runner |
| Codex identity | Runner Executor; never stored by Worker or Runtime |
| Managed GitHub operation credentials | minted by Worker for the exact admitted Runtime/Runner operation |
| Optional Runtime/Runner redeploy webhooks | Runtime-only maintenance authority for fixed private infrastructure targets |

Do not provision browser-session secrets, GitHub App private signing keys, Codex identity, Docker socket access, or broad Portainer API credentials to Runtime.

Runtime's broader architectural role—including the thin-Worker/private-service direction—is tracked in [Architecture](../ARCHITECTURE.md#key-architectural-invariants). This guide is limited to current PostgreSQL/key operation and recovery.

## Enable semantic knowledge search

Use PostgreSQL 17 with pgvector 0.8.2 or a compatible release. Keep the existing PostgreSQL service, database and persistent volume. An image change must preserve the PostgreSQL major version, data directory ownership and mount paths. Verify the selected image against a restored copy of the existing volume before replacing it.

Back up the PostgreSQL database and matching Runtime key directory before the image or Runtime rollout. Use a PostgreSQL 17 image containing pgvector built for that server and platform. Keep the Runtime login limited to the existing database and its application schema.

In the ADT database, run the following as the database administrator after installing the extension binaries. Runtime needs `USAGE` on the extension schema and its existing schema creation authority.

```sql
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
```

Deploy Runtime before the Worker. Runtime creates the disposable embedding table on authorised refresh or rebuild. Required database migrations apply on installations with and without pgvector. The signed readiness response and the `runtime_started` log use the same Runtime release number. The log also includes the build SHA.

Configure these optional Runtime settings for the published knowledge index.

| Setting | Value |
| --- | --- |
| `ADT_RUNTIME_EMBEDDING_CONNECTION` | ID of an authorised OpenAI or Ollama Connection |
| `ADT_RUNTIME_EMBEDDING_MODEL` | Embedding model on that Connection |
| `ADT_RUNTIME_EMBEDDING_DIMENSIONS` | Expected model dimensions, from 1 through 4096 |
| `ADT_RUNTIME_EMBEDDING_BATCH_SIZE` | Chunks per request, from 1 through 8. Defaults to 4 |
| `ADT_RUNTIME_EMBEDDING_PROTOCOL` | Use `native` for the Ollama embedding endpoint or `openai-compatible` for that same authorised origin's compatible endpoint |
| `ADT_RUNTIME_EMBEDDING_TIMEOUT_MS` | Provider deadline, from 500 through 10,000 milliseconds. Defaults to 5,000 |

OpenAI uses the OpenAI embeddings endpoint on the Connection's fixed trusted origin. Ollama uses the existing Runtime allowlist and an embedding-capable model. Runtime uses a separately selected embedding model and the Connection's existing vault authentication. Confirm the configured dimensions with the provider. Queries and chunks use bounded inputs, and ADT labels lexical results when the selected embedding capability is unavailable.

Open **Diagnostics & maintenance → Knowledge retrieval** or **Advisor → Knowledge** to inspect capability and progress. Missing binaries, a disabled extension, inaccessible extension objects, incomplete provider configuration and indexing failures leave ordinary ADT functionality and lexical retrieval available. Ask a database administrator to correct extension schema and access problems. Runtime uses its existing limited database role and can use the public extension types and functions when granted the required privileges.

As a policy administrator, run **Refresh index** until the embedded count matches the current chunk count. Each refresh advances a bounded batch and keeps completed embeddings. The configured Connection, model, dimensions, failure count and retry eligibility appear in the panel. Changing embedding configuration starts a new indexed set. **Rebuild index** replaces the derived vectors and is useful for a deliberate rebuild. Both actions check the current Git branch. Search resolves supersession directly from Git even while semantic indexing is incomplete.

For recovery, keep the Git repository and required Runtime schema. The derived search and embedding tables can be rebuilt from the published knowledge. Restore PostgreSQL with a compatible extension and the matching Runtime key directory. If rolling back across Runtime migration revisions, follow the matched database and key restore procedure above. Removing the embedding settings keeps lexical search available.
