# Connect ADT Runtime to Codex Runner in Swarm

Use the existing Swarm overlay shared by Runtime and Runner Controller. The examples use `traefik-overlay`. If your deployment uses a different name, point both stack definitions at that same existing overlay. Docker service discovery resolves `codex-runner-controller` on the shared network.

Set these values on Runtime and mount the existing `Codex_Runner_Shared_Secret` in both services.

```yaml
CODEX_RUNNER_TRANSPORT: swarm-internal
CODEX_RUNNER_BASE_URL: http://codex-runner-controller:8789
CODEX_RUNNER_SHARED_SECRET_FILE: /run/secrets/Codex_Runner_Shared_Secret
```

Keep Runtime on its PostgreSQL network and Controller on its private control overlay with Executor and Repository Manager. Keep Controller port 8789 unpublished. The shared secret authenticates requests. HTTP traffic on the shared overlay is unencrypted and assumes trusted infrastructure.

Use the examples for [bundled PostgreSQL](../adt-runtime/docker-stack.example.yml), [existing PostgreSQL](../adt-runtime/docker-stack.existing-postgres.example.yml), and the [split Runner](../codex-runner/docker-stack.split.example.yml). After deployment, refresh Runner readiness in ADT Diagnostics.

## Use the HTTPS fallback

Point `CODEX_RUNNER_BASE_URL` at your configured Runner HTTPS endpoint and set `CODEX_RUNNER_TRANSPORT=https` or omit it. Keep the Runner shared secret. If the HTTPS route uses Cloudflare Access, mount its existing credentials and set `CODEX_RUNNER_ACCESS_CLIENT_ID_FILE` and `CODEX_RUNNER_ACCESS_CLIENT_SECRET_FILE`.
