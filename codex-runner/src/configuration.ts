import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import {createPrivateKey,createPublicKey} from "node:crypto";
export const JOB_REQUEST_BODY_LIMIT=1_970_000;
export const JOB_PROMPT_UTF8_LIMIT=524_320;

export type RunnerRole="integrated"|"controller"|"executor"|"repository-manager";
export interface RunnerConfiguration { role?:RunnerRole;host:string; port:number; sharedSecret?:string;executorSigningPrivateKey?:string;executorVerifyingPublicKey?:string;executorBaseUrl?:string;repositoryManagerBaseUrl?:string;repositoryStateRoot?:string;workspaceRoot?:string;redeployWebhook?:string;redeployConfigurationInvalid?:boolean;runnerVersion:string; codexCommand:string; requestBodyLimit:number; jobRequestBodyLimit:number; deviceAuthCompatible:boolean;environmentsFile?:string;stateDirectory:string;jobDurationMs:number;codexHome:string;sqliteHome?:string;sqliteBackupRoot:string;sqliteBackupIntervalMs:number;sqliteBackupRetention:number }

const environmentsPath = "/run/config/codex-environments.json";
const rolePorts: Record<RunnerRole, number> = { integrated: 8789, controller: 8789, executor: 8790, "repository-manager": 8791 };

async function readConfigurationFile(path: string, encoding: "utf8") {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 65_536) throw new Error();
    return await file.readFile(encoding);
  } finally { await file.close(); }
}

async function readNamed(environment: NodeJS.ProcessEnv, name: string, path: string, label: string,
  optional = false, read = readConfigurationFile): Promise<string | undefined> {
  const direct = environment[name], override = environment[`${name}_FILE`];
  if (direct !== undefined && override !== undefined) throw new Error(`ambiguous_${label}_configuration`);
  let value = direct;
  if (value === undefined) {
    if (override === undefined) {
      try { await lstat(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${label}_file_unreadable`);
        if (optional) return undefined;
        throw new Error(`${label}_missing`);
      }
    }
    try { value = (await read(override ?? path, "utf8")).replace(/\r?\n$/, ""); }
    catch { throw new Error(`${label}_file_unreadable`); }
  }
  if (!value.trim()) throw new Error(`${label}_empty`);
  return value;
}

export async function loadSecret(environment: NodeJS.ProcessEnv = process.env, read = readConfigurationFile): Promise<string> {
  return (await readNamed(environment, "CODEX_RUNNER_SHARED_SECRET", "/run/secrets/Codex_Runner_Shared_Secret",
    "shared_secret", false, read))!;
}

async function environmentCatalogue(override: string | undefined) {
  if (override !== undefined) {
    if (!override.trim()) throw new Error("invalid_environments_configuration");
    return override;
  }
  try { await lstat(environmentsPath); return environmentsPath; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("invalid_environments_configuration");
    return undefined;
  }
}

export async function loadConfiguration(environment: NodeJS.ProcessEnv = process.env): Promise<RunnerConfiguration> {
  const role = (environment.CODEX_RUNNER_ROLE ?? "integrated") as RunnerRole;
  if (!Object.hasOwn(rolePorts, role)) throw new Error("invalid_runner_role");
  const host = environment.HOST ?? "0.0.0.0";
  const port = Number(environment.PORT ?? rolePorts[role]);
  const jobDurationMs = Number(environment.CODEX_RUNNER_JOB_DURATION_MS ?? 7_000_000);
  if (!host.trim() || host.length > 255) throw new Error("invalid_host");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid_port");
  if (!Number.isInteger(jobDurationMs) || jobDurationMs < 1_000 || jobDurationMs > 7_000_000) throw new Error("invalid_job_duration");
  const sharedSecret=role==="executor"||role==="repository-manager"?undefined:await loadSecret(environment);
  const executorSigningPrivateKey=role==="controller"?await readNamed(environment, "CODEX_RUNNER_EXECUTOR_SIGNING_PRIVATE_KEY", "/run/secrets/Codex_Runner_Executor_Signing_Private_Key", "executor_signing_private_key"):undefined;
  const executorVerifyingPublicKey=role==="executor"||role==="repository-manager"?await readNamed(environment, "CODEX_RUNNER_EXECUTOR_VERIFYING_PUBLIC_KEY", "/run/config/executor-verifying-public-key.pem", "executor_verifying_public_key"):undefined;
  try{if(executorSigningPrivateKey&&createPrivateKey(executorSigningPrivateKey).asymmetricKeyType!=="ed25519")throw new Error();if(executorVerifyingPublicKey&&createPublicKey(executorVerifyingPublicKey).asymmetricKeyType!=="ed25519")throw new Error()}catch{throw new Error("invalid_executor_authentication_key")}
  const executorBaseUrl=role==="controller"?(environment.CODEX_RUNNER_EXECUTOR_URL??"http://codex-runner-executor:8790"):undefined;if(executorBaseUrl){const url=new URL(executorBaseUrl);if(url.protocol!=="http:"||url.username||url.password||url.pathname!=="/"||url.search||url.hash)throw new Error("invalid_executor_url")}
  const repositoryManagerBaseUrl=role==="controller"?(environment.CODEX_RUNNER_REPOSITORY_MANAGER_URL??"http://codex-runner-repository-manager:8791"):undefined;if(repositoryManagerBaseUrl){const url=new URL(repositoryManagerBaseUrl);if(url.protocol!=="http:"||url.username||url.password||url.pathname!=="/"||url.search||url.hash)throw new Error("invalid_repository_manager_url")}
  let redeployWebhook: string | undefined, redeployConfigurationInvalid = false;
  if (role === "controller") {
    try {
      const value = await readNamed(environment, "CODEX_RUNNER_EXECUTOR_REDEPLOY_WEBHOOK",
        "/run/secrets/Codex_Runner_Executor_Redeploy_Webhook", "executor_redeploy_webhook", true);
      if (value !== undefined) {
        const url = new URL(value);
        if (value.length > 2048 || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
        redeployWebhook = value;
      }
    } catch { redeployConfigurationInvalid = true; }
  }
  const codexHome = environment.CODEX_HOME ?? "/data/codex";
  const sqliteHome = environment.CODEX_SQLITE_HOME ?? (role === "executor" && environment.CODEX_RUNNER_CONTAINER === "1"
    ? "/data/codex-sqlite" : undefined);
  const sqliteBackupRoot = environment.CODEX_RUNNER_SQLITE_BACKUP_ROOT ?? `${codexHome}/.adt/sqlite-backups`;
  const sqliteBackupIntervalMs = Number(environment.CODEX_RUNNER_SQLITE_BACKUP_INTERVAL_MS ?? 86_400_000);
  const sqliteBackupRetention = Number(environment.CODEX_RUNNER_SQLITE_BACKUP_RETENTION ?? 14);
  if (![codexHome, sqliteBackupRoot, ...(sqliteHome === undefined ? [] : [sqliteHome])].every(isAbsolute))
    throw new Error("sqlite_storage_path_must_be_absolute");
  const environmentsFile = role === "executor" ? undefined : await environmentCatalogue(environment.CODEX_RUNNER_ENVIRONMENTS_FILE);
  if(!Number.isSafeInteger(sqliteBackupIntervalMs)||sqliteBackupIntervalMs<60_000||sqliteBackupIntervalMs>31*86_400_000)throw new Error("invalid_sqlite_backup_interval");
  if(!Number.isSafeInteger(sqliteBackupRetention)||sqliteBackupRetention<1||sqliteBackupRetention>365)throw new Error("invalid_sqlite_backup_retention");
  const repositoryStateRoot=environment.CODEX_RUNNER_REPOSITORY_STATE_ROOT??"/data/repositories";if(!repositoryStateRoot.startsWith("/"))throw new Error("repository_state_path_must_be_absolute");
  return{role,host,port,sharedSecret,executorSigningPrivateKey,executorVerifyingPublicKey,executorBaseUrl,repositoryManagerBaseUrl,repositoryStateRoot,workspaceRoot:environment.CODEX_RUNNER_WORKSPACE_ROOT??"/workspaces",redeployWebhook,redeployConfigurationInvalid,runnerVersion:environment.CODEX_RUNNER_VERSION??"development",codexCommand:environment.CODEX_COMMAND??"codex",requestBodyLimit:16_384,jobRequestBodyLimit:JOB_REQUEST_BODY_LIMIT,deviceAuthCompatible:environment.CODEX_DEVICE_AUTH_COMPATIBLE==="1",environmentsFile,stateDirectory:environment.CODEX_RUNNER_STATE_DIR??"/data/runner",jobDurationMs,codexHome,sqliteHome,sqliteBackupRoot,sqliteBackupIntervalMs,sqliteBackupRetention};
}
