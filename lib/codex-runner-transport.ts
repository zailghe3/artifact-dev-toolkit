export type CodexRunnerTransport = "https" | "swarm-internal";

export interface CodexRunnerTransportConfiguration {
  transport?: string;
  baseUrl: string;
  sharedSecret: string;
  accessClientId?: string;
  accessClientSecret?: string;
}

const internalEndpoint = "http://codex-runner-controller:8789";
const httpsEndpoint = /^https:\/\/[^/?#\\\s]+\/?$/i;
const headerValue = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value === value.trim() && /^[\x20-\x7e\x80-\xff]+$/.test(value);

export function runnerTransportCategory(value: unknown): CodexRunnerTransport | "invalid" {
  if (value === undefined || value === "https") return "https";
  return value === "swarm-internal" ? value : "invalid";
}

/** Read only from operator-controlled Runtime configuration. */
export type RunnerTransportEnvironment = Partial<Record<
  `CODEX_RUNNER_${"TRANSPORT" | "BASE_URL" | "SHARED_SECRET" | "ACCESS_CLIENT_ID" | "ACCESS_CLIENT_SECRET"}`, string>>;

export function runnerTransportFromEnvironment(env: RunnerTransportEnvironment): CodexRunnerTransportConfiguration {
  return {
    transport: env.CODEX_RUNNER_TRANSPORT,
    baseUrl: env.CODEX_RUNNER_BASE_URL ?? "",
    sharedSecret: env.CODEX_RUNNER_SHARED_SECRET ?? "",
    accessClientId: env.CODEX_RUNNER_ACCESS_CLIENT_ID,
    accessClientSecret: env.CODEX_RUNNER_ACCESS_CLIENT_SECRET,
  };
}

export function validateRunnerTransport(input: unknown) {
  if (!input || typeof input !== "object") throw new Error("configuration_missing");
  const { transport, baseUrl, sharedSecret, accessClientId, accessClientSecret } = input as Record<string, unknown>;
  const mode = runnerTransportCategory(transport);
  const invalid = () => new Error("configuration_missing");
  if (mode === "invalid" || typeof baseUrl !== "string" || !headerValue(sharedSecret)) throw invalid();

  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    "X-Codex-Runner-Secret": sharedSecret,
    "X-ADT-Runner-Diagnostics": "1",
  };
  if (mode === "swarm-internal") {
    if (baseUrl !== internalEndpoint && baseUrl !== internalEndpoint + "/") throw invalid();
  } else {
    if (!httpsEndpoint.test(baseUrl)) throw invalid();
    if (accessClientId !== undefined || accessClientSecret !== undefined) {
      if (!headerValue(accessClientId) || !headerValue(accessClientSecret)) throw invalid();
      headers["CF-Access-Client-Id"] = accessClientId;
      headers["CF-Access-Client-Secret"] = accessClientSecret;
    }
  }
  let endpoint: URL;
  try { endpoint = new URL(baseUrl); } catch { throw invalid(); }
  if (mode === "https" && (endpoint.username || endpoint.password || baseUrl.includes("@") ||
    !endpoint.hostname.includes(".") || /^(?:\d+\.){3}\d+$/.test(endpoint.hostname) ||
    /\.(?:localhost|local|internal)\.?$/.test(endpoint.hostname))) throw invalid();
  return { mode, endpoint, headers };
}
