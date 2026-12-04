import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";

const filenames: Record<string, string> = {
  ADT_RUNTIME_AUTH_SECRET: "ADT_Runtime_Auth_Secret",
  ADT_RUNTIME_DB_PASSWORD: "ADT_Runtime_Postgres_Password",
  ADT_RUNTIME_REDEPLOY_WEBHOOK: "ADT_Runtime_Redeploy_Webhook",
  ADT_RUNTIME_S3_ACCESS_KEY_ID: "ADT_Runtime_S3_Access_Key_ID",
  ADT_RUNTIME_S3_SECRET_ACCESS_KEY: "ADT_Runtime_S3_Secret_Access_Key",
  ADT_RUNTIME_S3_SESSION_TOKEN: "ADT_Runtime_S3_Session_Token",
  CODEX_RUNNER_SHARED_SECRET: "Codex_Runner_Shared_Secret",
  CODEX_RUNNER_EXECUTOR_REDEPLOY_WEBHOOK: "Codex_Runner_Executor_Redeploy_Webhook",
  CODEX_RUNNER_CONTROLLER_REDEPLOY_WEBHOOK: "Codex_Runner_Controller_Redeploy_Webhook",
  CODEX_RUNNER_REPOSITORY_MANAGER_REDEPLOY_WEBHOOK: "Codex_Runner_Repository_Manager_Redeploy_Webhook",
  CODEX_RUNNER_ACCESS_CLIENT_ID: "ADT_Codex_Runner_Access_Client_ID",
  CODEX_RUNNER_ACCESS_CLIENT_SECRET: "ADT_Codex_Runner_Access_Client_Secret",
};

type Environment = Record<string, string | undefined>;

export class SecretConfigurationError extends Error {
  readonly reason: "ambiguous" | "missing" | "empty" | "unreadable";
  constructor(name: string, reason: SecretConfigurationError["reason"]) {
    super(`${name.toLowerCase()}_${reason}`);
    this.reason = reason;
  }
}

export function optionalSecretValue(name: string, env: Environment = process.env): string | undefined {
  const direct = env[name], override = env[`${name}_FILE`];
  if (direct !== undefined && override !== undefined) throw new SecretConfigurationError(name, "ambiguous");
  const path = override ?? (filenames[name] ? `/run/secrets/${filenames[name]}` : undefined);
  let value = direct;
  if (value === undefined && path !== undefined) {
    if (override === undefined) {
      try { lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new SecretConfigurationError(name, "unreadable");
      }
    }
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > 65_536) throw new Error();
        value = readFileSync(fd, "utf8");
      } finally { closeSync(fd); }
    } catch { throw new SecretConfigurationError(name, "unreadable"); }
  }
  if (value === undefined) return undefined;
  if (!value.trim()) throw new SecretConfigurationError(name, "empty");
  return value.trim();
}

export function secretValue(name: string, env: Environment = process.env): string {
  const value = optionalSecretValue(name, env);
  if (value === undefined) throw new SecretConfigurationError(name, "missing");
  return value;
}
