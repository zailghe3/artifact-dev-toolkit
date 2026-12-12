# ADT configuration reference

Keep service identities and URLs, roles, transports, networking, database and storage connectivity, and infrastructure security policy in deployment configuration. Runtime and Runner supply standard technical defaults. Use **Settings** for repository permissions and semantic indexing. Git remains authoritative for executable definitions, Connection definitions, and published knowledge. Runtime PostgreSQL holds operational settings and the encrypted credential vault.

## Docker deployment

| Service | Deployment settings |
| --- | --- |
| Runtime | Set `TZ`, `ADT_RUNTIME_DB_HOST`, `ADT_RUNTIME_DB_NAME`, `ADT_RUNTIME_DB_USER`, and `ADT_RUNTIME_WORKER_URL`. For Runner, set `CODEX_RUNNER_TRANSPORT` and `CODEX_RUNNER_BASE_URL`. For Files, set `ADT_RUNTIME_S3_ENDPOINT`, `ADT_RUNTIME_S3_REGION`, and `ADT_RUNTIME_S3_BUCKET`. |
| Runtime security | Configure `ADT_PERMISSION_RECOVERY_ADMINISTRATORS` as described below. See [Ollama operations](../adt-runtime/README.md#ollama) for provider endpoint setup. |
| Runner Controller | Set `TZ`, `CODEX_RUNNER_ROLE=controller`, `CODEX_RUNNER_EXECUTOR_URL`, and `CODEX_RUNNER_REPOSITORY_MANAGER_URL`. |
| Runner Executor and Repository Manager | Set `TZ`, the respective `CODEX_RUNNER_ROLE`, and `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` as shown in the split stack. |
| Integrated Runner | The image defaults to the integrated role. Mount the shared secret, configuration, and state shown in the Compose example. |

See the [Runtime stack](../adt-runtime/docker-stack.existing-postgres.example.yml), [bundled PostgreSQL stack](../adt-runtime/docker-stack.example.yml), [split Runner stack](../codex-runner/docker-stack.split.example.yml), [integrated Runner Compose](../codex-runner/docker-compose.example.yml), and [object storage overlay example](object-storage.md#runtime-stack-additions). Each infrastructure service retains its own startup and recovery configuration.

### Secret mounts

Mount a Docker secret at `/run/secrets/<target>` to use its standard path. External secret names can differ. Set the service mount's `target` to the filename below, or keep the existing mount and set its corresponding `_FILE` override. All listed variables accept their unsuffixed direct-value form. Use exactly one explicit form. An empty value, unreadable file, or conflicting explicit settings fail closed. An absent optional secret leaves the corresponding capability unavailable or unused. An invalid optional secret disables that capability and produces a bounded configuration failure.

| Container-side target | File override | Mount on |
| --- | --- | --- |
| `ADT_Runtime_Auth_Secret` | `ADT_RUNTIME_AUTH_SECRET_FILE` | Runtime, required. Configure the matching shared secret separately on the Worker. |
| `ADT_Runtime_Postgres_Password` | `ADT_RUNTIME_DB_PASSWORD_FILE` | Runtime, required. Preserve the PostgreSQL service's own password/bootstrap mounts. |
| `Codex_Runner_Shared_Secret` | `CODEX_RUNNER_SHARED_SECRET_FILE` | Controller and integrated Runner, required. Runtime, required when using Runner. |
| `Codex_Runner_Executor_Signing_Private_Key` | `CODEX_RUNNER_EXECUTOR_SIGNING_PRIVATE_KEY_FILE` | Controller only, required. |
| `Codex_Runner_Executor_Redeploy_Webhook` | `CODEX_RUNNER_EXECUTOR_REDEPLOY_WEBHOOK_FILE` | Controller for emergency recovery and Runtime for split Runner maintenance, optional. |
| `Codex_Runner_Controller_Redeploy_Webhook` | `CODEX_RUNNER_CONTROLLER_REDEPLOY_WEBHOOK_FILE` | Runtime, optional. |
| `Codex_Runner_Repository_Manager_Redeploy_Webhook` | `CODEX_RUNNER_REPOSITORY_MANAGER_REDEPLOY_WEBHOOK_FILE` | Runtime, optional. |
| `ADT_Runtime_Redeploy_Webhook` | `ADT_RUNTIME_REDEPLOY_WEBHOOK_FILE` | Runtime, optional. |
| `ADT_Runtime_S3_Access_Key_ID` | `ADT_RUNTIME_S3_ACCESS_KEY_ID_FILE` | Runtime, required when using Files. |
| `ADT_Runtime_S3_Secret_Access_Key` | `ADT_RUNTIME_S3_SECRET_ACCESS_KEY_FILE` | Runtime, required when using Files. |
| `ADT_Runtime_S3_Session_Token` | `ADT_RUNTIME_S3_SESSION_TOKEN_FILE` | Runtime, optional for temporary storage credentials. |
| `ADT_Codex_Runner_Access_Client_ID` | `CODEX_RUNNER_ACCESS_CLIENT_ID_FILE` | Runtime, only for HTTPS Runner behind Cloudflare Access. |
| `ADT_Codex_Runner_Access_Client_Secret` | `CODEX_RUNNER_ACCESS_CLIENT_SECRET_FILE` | Runtime, only for HTTPS Runner behind Cloudflare Access. |

Split maintenance requires all three Runner redeploy webhooks on Runtime. Use the [maintenance overlay](../adt-runtime/docker-stack.maintenance.example.yml). The Controller uses its Executor webhook independently of Runtime availability. Executor and Repository Manager only receive the public verification key from the Controller key pair. Runtime ignores Cloudflare Access settings on `swarm-internal`. Configure both Access credentials together for HTTPS when needed. Standard S3 credential mounts alone leave Files unconfigured.

### Technical defaults and overrides

| Setting | Default |
| --- | --- |
| `ADT_RUNTIME_HOST`, `ADT_RUNTIME_PORT` | `0.0.0.0`, `8080` |
| `ADT_RUNTIME_DB_PORT` | `5432` |
| `ADT_RUNTIME_ROOT_KEY_FILE` | `/runtime-keys/root.json`. Keep an explicit override when the existing key lives elsewhere. |
| `ADT_RUNTIME_S3_PATH_STYLE`, `ADT_RUNTIME_S3_MAX_UPLOAD_BYTES` | `true`, `26214400` |
| `ADT_RUNTIME_S3_CONNECTION_TIMEOUT_MS`, `ADT_RUNTIME_S3_OPERATION_TIMEOUT_MS` | `3000`, `30000` |
| Runner `HOST`, `PORT` | `0.0.0.0`. Integrated and Controller `8789`, Executor `8790`, Repository Manager `8791` |
| `CODEX_RUNNER_ENVIRONMENTS_FILE` | `/run/config/codex-environments.json` where mounted. An unconfigured integrated installation can run without a catalogue. |
| `CODEX_RUNNER_EXECUTOR_VERIFYING_PUBLIC_KEY_FILE` | `/run/config/executor-verifying-public-key.pem` for Executor and Repository Manager. The existing direct public-key override also works. |
| `CODEX_HOME`, `CODEX_SQLITE_HOME` | `/data/codex`, with a separate `/data/codex-sqlite` for the containerised Executor. Local and integrated use retains its existing explicit SQLite override. |
| `CODEX_RUNNER_STATE_DIR`, `CODEX_RUNNER_WORKSPACE_ROOT`, `CODEX_RUNNER_REPOSITORY_STATE_ROOT` | `/data/runner`, `/workspaces`, `/data/repositories` respectively |
| `CODEX_RUNNER_SQLITE_BACKUP_ROOT`, `CODEX_RUNNER_SQLITE_BACKUP_INTERVAL_MS`, `CODEX_RUNNER_SQLITE_BACKUP_RETENTION` | `$CODEX_HOME/.adt/sqlite-backups`, `86400000`, `14` |
| `ADT_RUNTIME_EMBEDDING_BATCH_SIZE`, `ADT_RUNTIME_EMBEDDING_TIMEOUT_MS` | `4` and `5000`. Keep overrides within 1–8 chunks and 500–10,000 ms. |

Set matching service URLs and health probes when overriding ports. Keep the Executor SQLite volume node-local and separate from the NFS-backed Codex home. Keep GitHub, Worker signing, provider, and infrastructure credentials on the components that own them.

## Repository permissions and recovery

Set Runtime's `ADT_PERMISSION_RECOVERY_ADMINISTRATORS` to a comma-separated list of numeric `repositoryId:githubUserId` pairs for trusted accounts with current access to the configured artifact repository. Use the GitHub IDs of the **artifact repository** and **user**. Keep at least one working recovery account and confirm a session in **Settings → Repository permissions**. A recovery administrator can grant or revoke their own operational capabilities and delegate permission administration to other accounts. In a single-user installation, select **Use my GitHub username** and explicitly grant each needed capability. Those grants are persisted and audited. Recovery access remains controlled by Runtime infrastructure configuration independently of database grants. Delegated administrators can manage operational permissions for other users. They cannot manage other permission administrators, change their own assignments, or alter infrastructure recovery. Permission administrators receive no operational capability implicitly.

Users need current repository access even when they have a stored assignment. Grants follow verified GitHub numeric identities after a username change. The administration page shows the recorded username and numeric identity and the recent grant and revoke audit. GitHub identity resolution runs on Runtime against the GitHub Users API. Settings distinguishes invalid legacy usernames, unknown accounts, temporary GitHub failures, missing repository scope and invalid recovery configuration. Correct the affected Runtime configuration or retry loading permissions after GitHub recovers. ADT imports legacy roles only into a repository named in the recovery configuration and commits the import after every identity resolves. Existing per-tool reviewer restrictions continue to narrow approval eligibility.

If you lose administrative access, correct the infrastructure recovery pairs, reload Runtime and sign in with a configured recovery identity. Confirm access under **Settings → Repository permissions**.

## Historical configuration migrations

See the [December 2026 configuration migration](adt-configuration-migration-2026-12.md) for the original import, cleanup and rollback procedure.
