# Connect ADT Runtime to Codex Runner in Swarm

Use a dedicated encrypted Linux Swarm overlay for the Runtime and Runner Controller. Runtime sends the existing `Codex_Runner_Shared_Secret` and may send sensitive job or release data. Swarm's internal network setting restricts external access. The separate encryption option protects cross-node traffic with IPsec.

## Provision and verify the overlay

Run on a Swarm manager before updating either stack.

```sh
docker network create --driver overlay --internal --opt encrypted adt-runtime-runner-private
docker network inspect adt-runtime-runner-private \
  --format 'driver={{.Driver}} scope={{.Scope}} internal={{.Internal}} options={{json .Options}}'
```

Verify `driver=overlay`, `scope=swarm`, `internal=true` and the presence of the `encrypted` key in `.Options`. Docker accepts `--opt encrypted=true` too. Check an existing network before reuse. A network with the wrong options must be replaced before use. Leave manual container attachment disabled.

Allow Swarm control traffic on TCP 2377 to managers, node discovery on TCP and UDP 7946, and overlay traffic on UDP 4789 or your configured data-path port. Allow IP protocol 50 (IPsec ESP) between participating Linux nodes. Keep the overlay data path on trusted node networks. [Docker overlay driver](https://docs.docker.com/engine/network/drivers/overlay/) · [Swarm network requirements](https://docs.docker.com/engine/swarm/swarm-tutorial/)

## Update the Portainer stack

Merge these entries into the existing Compose. Keep other Runtime environment variables and secret mounts. These are the transport-specific settings for the named services.

```yaml
services:
  adt-runtime:
    environment:
      CODEX_RUNNER_TRANSPORT: swarm-internal
      CODEX_RUNNER_BASE_URL: http://codex-runner-controller:8789
      CODEX_RUNNER_SHARED_SECRET_FILE: /run/secrets/Codex_Runner_Shared_Secret
    networks:
      traefik-overlay: {}
      adt-runtime-runner-private: {}
    secrets:
      - Codex_Runner_Shared_Secret
      # Keep the other Runtime secrets.
  codex-runner-controller:
    networks:
      adt-runtime-runner-private:
        aliases: [codex-runner-controller]
      codex-runner-control-overlay: {}
networks:
  adt-runtime-runner-private:
    external: true
secrets:
  Codex_Runner_Shared_Secret:
    external: true
```

- Append the new network to Runtime's existing list, including its PostgreSQL network. Keep Controller's existing shared secret mount and private control overlay. Only these two services may join the new overlay. Keep the Executor and Repository Manager on their current isolated networks.
- Remove Controller's `traefik-overlay` attachment when switching Runtime to internal mode. Swarm can resolve the same Controller service name on a second shared network, so the encrypted overlay must be the only network shared by Runtime and Controller. Runtime's Traefik attachment can continue serving Worker-to-Runtime ingress.
- Remove the Controller's Traefik router/service labels when retiring its external route. If external Runner access is required, place that ingress on a separate overlay shared by Traefik and Controller to which Runtime has no attachment. Leave port 8789 unpublished on the host.
- Runtime does not use `CODEX_RUNNER_ACCESS_CLIENT_ID_FILE` or `CODEX_RUNNER_ACCESS_CLIENT_SECRET_FILE` in internal mode. You can remove those environment entries and the Runtime mounts for `ADT_Codex_Runner_Access_Client_ID` and `ADT_Codex_Runner_Access_Client_Secret`. Preserve the external secret objects if you need the HTTPS recovery path.
- Keep the Controller state, Executor Codex home and SQLite state, workspaces, Repository Manager state, PostgreSQL data and Runtime key volumes. Preserve any existing mount targets, owner and mode settings. This change does not require new secrets.

The repository has examples for both [bundled PostgreSQL](../adt-runtime/docker-stack.example.yml) and [existing PostgreSQL](../adt-runtime/docker-stack.existing-postgres.example.yml), plus the [split Runner](../codex-runner/docker-stack.split.example.yml).

## Roll out and verify

1. Save the existing Compose and note any queued, running or unconfirmed Runner operations. Choose an idle window before updating either service. Provision and inspect the overlay.
2. Use the published Runtime image that supports `swarm-internal`. Attach Controller to the new overlay and apply the Runtime connection settings. Coordinate the Controller ingress removal and Runtime cutover together. The Controller uses the same authenticated API in both modes.
3. Check the service attachments from the Swarm manager. Substitute your Portainer stack names in these commands.

   ```sh
   private_id=$(docker network inspect --format '{{.Id}}' adt-runtime-runner-private)
   docker service ls -q | xargs docker service inspect \
     --format '{{.Spec.Name}} {{range .Spec.TaskTemplate.Networks}}{{.Target}} {{end}}' |
     awk -v id="$private_id" '{ for (i=2; i<=NF; i++) if ($i==id) print $1 }'
   docker service inspect RUNTIME_STACK_adt-runtime RUNNER_STACK_codex-runner-controller \
     --format '{{.Spec.Name}} networks={{json .Spec.TaskTemplate.Networks}} ports={{json .Endpoint.Ports}}'
   ```

   Expect exactly two service names in the first output. In the second output, check that the private overlay is their only common network and Controller has no published port.
4. In ADT Diagnostics, refresh Runner readiness. Verify Controller reachability, current protocol and release, Executor health, ChatGPT authentication, environment readiness and the verified state of the emergency-stop latch. In Runtime logs, correlate `runtime_management_request` and `runtime_runner_operation` by `requestId`. The latter records the downstream stage and outcome even when the management request returns HTTP 200. Match `clientRequestId` to Controller logs where present.
5. Once readiness is established, use an authorised low-impact Workflow to verify job completion. Check managed repository discovery where it is configured. Complete the separate external route retirement after confirming internal operation.

## Recover using HTTPS

Pause new Runner-backed submissions if the cutover fails. Restore the previous Controller ingress attachment and the existing Traefik routing. Restore Runtime's `CODEX_RUNNER_BASE_URL=https://cr.pouchet.net` and remove `CODEX_RUNNER_TRANSPORT` or set it to `https`. Restore the existing Access mounts and set:

```yaml
CODEX_RUNNER_ACCESS_CLIENT_ID_FILE: /run/secrets/ADT_Codex_Runner_Access_Client_ID
CODEX_RUNNER_ACCESS_CLIENT_SECRET_FILE: /run/secrets/ADT_Codex_Runner_Access_Client_Secret
CODEX_RUNNER_SHARED_SECRET_FILE: /run/secrets/Codex_Runner_Shared_Secret
```

Use the same Controller state. Refresh Diagnostics on HTTPS before resuming submissions. Check the original job or idempotency lookup and the managed Git branch or PR before acting on an unconfirmed result. Switching transport neither retries a mutation nor clears the emergency-stop latch.
