# ADT Runtime

ADT Runtime is Artifact Dev Toolkit's durable execution and private-service plane. The Cloudflare Worker remains the thin public control plane for browser sessions, user/repository authorisation, Git-backed admission, and GitHub App authority.

## Design boundary

- Runtime schedules, resumes, cancels, and recovers complete Workflows.
- PostgreSQL persists Conversations and their Run links, Workflow runs, checkpoints, attempts, approvals, tool journals, response actions, operational settings, and the encrypted repository-scoped credential vault.
- Runtime resolves provider/tool credentials for the exact admitted operation; credential values do not enter Git-authored definitions or browser state.
- Runtime hosts execution-heavy provider, tool, and security integrations and is the preferred boundary for capabilities that need private/homelab network access.
- The Worker retains broad GitHub App signing authority and brokers only short-lived repository credentials required by an admitted Runtime operation.
- Codex Runner remains a separate trust boundary for Codex identity, model-directed command execution, and managed Git authority.
- Runtime and Worker authenticate their service boundary and negotiate compatibility explicitly.

Runtime may own narrowly scoped infrastructure capabilities needed to operate services in its private environment. Those capabilities must remain in Runtime or another purpose-specific trusted homelab service rather than being transferred to Cloudflare or the browser.

## Operator contract

- Deploy `poulti/adt-runtime:latest` for normal tracked rollout or pin an immutable `poulti/adt-runtime:<git-sha>` image for explicit rollout/rollback.
- Use the committed stack examples as the operator baseline; exact image pins, mounts, resource limits, network names, and healthcheck mechanics remain authoritative there.
- Run Runtime as the non-root image user with a persistent protected Runtime key directory.
- Keep the Docker socket and broad infrastructure credentials outside Runtime.
- Keep ingress HTTPS and operator-owned. The unauthenticated `/healthz` endpoint exposes process health only.
- Trusted CI publishes immutable source-SHA images plus `latest`; deployment and private infrastructure remain operator-owned.

Runtime requires the external secrets and configuration documented in [PostgreSQL operations](../docs/runtime-postgresql.md). The shared `adt_runtime_auth` secret authenticates Worker/Runtime requests. Files use optional [private S3-compatible storage](../docs/object-storage.md).

### Optional maintenance control

Footer maintenance may be enabled by combining the base stack with `docker-stack.maintenance.example.yml`.

- Runtime may receive only the fixed private webhook URLs for the Runtime and split Runner services it is allowed to request redeployment for.
- The browser/Worker sends a fixed component target, not an arbitrary infrastructure URL.
- Webhook URLs remain Runtime-only and are excluded from readiness, diagnostics, responses, and logs.
- Missing maintenance webhooks do not prevent Runtime startup or unrelated execution.
- Portainer/Docker authority remains private and is not added to the public Cloudflare boundary.

The same Executor redeploy secret may be mounted independently by Runner Controller for emergency hard restart and by Runtime for the explicit Runner maintenance action; each component uses it only for its own bounded purpose.

## PostgreSQL and key material

Runtime requires PostgreSQL and initializes/validates its operational schema before reporting ready.

- Use `docker-stack.example.yml` for the standalone Runtime/PostgreSQL topology or `docker-stack.existing-postgres.example.yml` when PostgreSQL is operated separately.
- Keep PostgreSQL on a private network and persist its data independently from the Runtime container.
- Persist the Runtime key directory separately from PostgreSQL data and back up both as one recovery set.
- Runtime generates and owns the vault root and wrapping-key material stored in that protected directory.
- A missing or mismatched key/database pair fails closed.

See [PostgreSQL operations](../docs/runtime-postgresql.md) for deployment and recovery and the [configuration reference](../docs/adt-configuration.md) for default paths, secrets, and application settings.

## Worker and private-service configuration

The Worker needs the Runtime base URL and shared Runtime authentication secret. Set Runtime's `ADT_RUNTIME_WORKER_URL` to the canonical Worker origin for the scoped GitHub credential broker. Verify a signed broker request on the custom domain before retiring an alternative hostname.

Private provider/tool services are configured according to their owning connection or operator contract:

- public-provider credentials belong in the Runtime vault, not Runtime environment variables;
- MCP destinations follow the Runtime network-safety policy;
- Direct Ollama endpoints are selected through authorised ADT Connections;
- Codex Runner uses its own shared secret and remains a separate execution boundary. Use the existing shared Swarm overlay or a configured HTTPS endpoint. [Runner connection setup](../docs/runtime-runner-swarm.md)
- Security Profile services use non-secret Git configuration plus vault-backed credentials.

Do not provision Cloudflare credentials, GitHub App private keys, browser-session secrets, Codex identity, or broad Portainer/Docker credentials to Runtime.

### Conversation context settings

- `ADT_CONVERSATION_HISTORY_BYTES` sets the history budget in UTF-8 bytes. The default is 24,000 and the supported range is 1,024–60,000. Current input and history together must fit the Workflow input limit.
- `ADT_CONVERSATION_RECENT_TURNS` sets how many recent successful exchanges get first claim on the history budget. The default is three and the supported range is one to eight.
- A rolling summary carries older successful exchange content forward. Compatible entry Agents can merge new older material with their prior summary using a bounded, tool-free request. Local excerpts cover unavailable, unsupported, or uncertain summarisation.
- The exact input admitted to a Run and its context provenance are persisted for recovery and retry.

## Execution and recovery semantics

- Readiness advertises service compatibility, supported capabilities, image identity, and key identity without exposing secrets.
- Authenticated service requests are replay-protected and fail closed when malformed, stale, incompatible, or unsupported.
- Runtime advances the frozen ADT Workflow plan from durable PostgreSQL state.
- Workflow leases/fencing prevent a stale Runtime owner from committing after authority moves to another instance.
- Workflow interactions, existing approvals, and sensitive tool waits survive Runtime replacement. See [Deploy interactive Workflows](../docs/runtime-postgresql.md#deploy-interactive-workflows).
- Provider/tool work is durably journaled before later execution depends on it.
- Durable external task identities are polled/reconciled when available.
- Ambiguous synchronous provider/tool outcomes remain explicit and are not automatically replayed.
- Exact protocol fields, cryptographic construction, limits, deadlines, retry counters, and internal state transitions remain authoritative in source and tests.

## Tools and security

- Runtime owns bounded MCP discovery and invocation.
- New Workflow runs freeze the selected non-secret tool contract; normal Agent execution does not rediscover or broaden tool authority.
- Model-facing tool schemas never contain tool credentials.
- Each admitted invocation resolves only the credential and authority required for that exact call.
- ADT policy, optional human approval, and Security Profiles are evaluated before external execution.
- Security Profiles can only restrict already-authorised calls.
- Unknown external outcomes suspend Agent progression for reconciliation rather than causing another call.
- Provider/tool/security-specific limits and recovery operations are documented in [Agent tools and recovery](../docs/agent-tools-and-recovery.md).

## Diagnostics and commissioning

Commission the Runtime and each external capability separately.

1. Confirm container/process health.
2. Open **Diagnostics & maintenance** and review ADT Runtime infrastructure readiness for reachability, authentication, compatibility, and required capabilities.
3. Review the automatic execution-path results for management, storage, and scoped GitHub broker evidence. Use **Refresh observation** to repeat the Runtime checks after correcting a prerequisite.
4. Test the relevant provider/tool/Security Profile connection separately.
5. Run a real Workflow only after the required boundaries are ready.

Runtime readiness observations use authorised, bounded reads. Run provider and tool checks explicitly during commissioning.

Runtime logs use bounded structured stage/result/correlation evidence. They must not include secret values, prompts, provider payloads, arbitrary external response bodies, or raw exception text.

## Ollama

**Direct.** In ADT Connections, choose **Ollama — Direct** and enter the HTTP or HTTPS origin as reached from Runtime, for example `http://192.168.1.100:11434`. Load models, select the model, and save. Runtime allows RFC1918 LAN destinations and rejects loopback, link-local, metadata, special-purpose and unsafe DNS results. It pins validated DNS answers and rejects redirects. A bearer-authenticated endpoint change requires a key entered for that destination. Earlier Runs retain their frozen URL and credential reference.

**Browser.** Start Ollama on the computer that opens ADT and load an installed model. Set `OLLAMA_ORIGINS` to the actual ADT HTTPS origin and restart Ollama. Keep Ollama on its default loopback listener and leave port 11434 closed to the LAN. If your loopback listener uses another port, configure that port in the tab. Set `OLLAMA_NO_CLOUD=1` if the Ollama installation exposes cloud features and must perform all inference locally. Use an installed local model for commissioning.

1. Open ADT over HTTPS in a current Chromium tab. Choose **Connect local Ollama** and grant Local Network Access when prompted. In managed browsers, policy can disable this access. Browser support varies. A failed fetch may hide whether the browser blocked the request or Ollama was unreachable.
2. Create an **Ollama — Browser (local computer)** Connection. Pick a model from the local catalogue and select **Test local model**. Keep the tab open and the computer awake while running an Agent or Workflow through Conversations.
3. For commissioning, run a text Agent and a tool-enabled Agent with a tool-capable local model. Confirm the result and the tool proposal in Run activity. Open a second tab and verify it cannot launch using the first tab's bridge. Reload the original tab and confirm it reattaches. Disconnect it before another model turn and observe **Waiting for local model** and timeout. Close the original tab after dispatch and confirm the Run records the uncertain outcome without repeating inference. Exercise cancellation during a model request and check that the Run cannot advance from a late response.

Browser inference passes through ADT Runtime and the Cloudflare relay. The relay holds no conversation history. If the bridge disconnects before dispatch, Runtime waits up to 60 seconds within the Agent deadline. Once the browser accepts dispatch, loss of contact can leave the result uncertain. A completed model response can be retrieved again for the same Run and model turn for up to five minutes. Runtime acknowledges the response after committing it and any tool proposals to the Agent journal. The relay discards the response on acknowledgement or expiry. After a Runtime restart, the journal lets it retry acknowledgement and resume the committed turn. Cancellation requests an abort from the originating browser. Ollama may still complete an accepted request.

**Deployment.** Deploy compatible Worker and Runtime versions. The Worker declares the SQLite-backed `OllamaBrowserRelay` export and `OLLAMA_BROWSER_RELAY` binding in Wrangler. Its first compatible deployment provisions the namespace. Runtime installs its browser binding schema alongside its regular PostgreSQL migrations. The relay reuses `ADT_RUNTIME_WORKER_URL` and the existing Runtime authentication secret. Rollout failures surface as unavailable or incompatible services. Browser mode has no alternate provider route.

[Ollama environment setup](https://ollama.com/faq#how-do-i-configure-ollama-server) · [Chromium Local Network Access](https://developer.chrome.com/blog/local-network-access)

## Release identity

- Runtime exposes immutable source/image identity and a monotonic release generation used for application compatibility/freshness.
- Worker and Runtime Git commits do not need to match.
- Runtime image-input changes update the source-controlled release generation under CI policy.
- Exact release numbers and rollout ordering belong in `release.json` and trusted delivery workflows, not this document.

## Durable Agent execution contract

- Runtime performs bounded model turns, durable tool progression, security evaluation, and exact admitted tool calls through authenticated service operations.
- Model execution and tool execution have separate authority/credential boundaries.
- Runtime persists conversations, proposals, approvals, budgets, results, and uncertainty needed to resume safely.
- Missing external results never imply non-execution.
- A replacement Runtime resumes from durable PostgreSQL state rather than replaying prior external work.
- Provider-specific SDK/protocol choices remain implementation detail unless they form an externally visible product contract.
