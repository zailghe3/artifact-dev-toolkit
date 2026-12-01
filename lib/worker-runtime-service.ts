import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { RuntimeControlCommand } from "../adt-runtime/src/runtime-control-contract.ts";
import type { ADTRuntimeConfiguration } from "./adt-runtime-client.ts";
import { runtimeControl } from "./runtime-service-client.ts";

export async function getWorkflowEnvironment() {
  const { env } = await getCloudflareContext({ async: true });
  return env as CloudflareEnv;
}

export function adtRuntimeConfiguration(env: Record<string, unknown>): ADTRuntimeConfiguration {
  return {
    baseUrl: typeof env.ADT_RUNTIME_BASE_URL === "string" ? env.ADT_RUNTIME_BASE_URL : undefined,
    authSecret: typeof env.ADT_RUNTIME_AUTH_SECRET === "string" ? env.ADT_RUNTIME_AUTH_SECRET : undefined,
  };
}

export async function workflowRuntimeCommand<T>(command: RuntimeControlCommand): Promise<T> {
  const env = await getWorkflowEnvironment();
  return runtimeControl(adtRuntimeConfiguration(env as unknown as Record<string, unknown>), command);
}
