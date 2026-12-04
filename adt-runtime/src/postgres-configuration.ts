import type { PoolConfig } from "pg";
import { secretValue } from "./protocol.js";

export function readRuntimePostgresConfiguration(env = process.env): { pool: PoolConfig; keyPath: string } {
  const { ADT_RUNTIME_DB_HOST: host, ADT_RUNTIME_DB_NAME: database, ADT_RUNTIME_DB_USER: user,
    ADT_RUNTIME_DB_PORT: portValue, ADT_RUNTIME_ROOT_KEY_FILE: keyPath = "/runtime-keys/root.json" } = env;
  if (["ADT_RUNTIME_DB_HOST", "ADT_RUNTIME_DB_NAME", "ADT_RUNTIME_DB_USER", "ADT_RUNTIME_DB_PORT",
    "ADT_RUNTIME_ROOT_KEY_FILE", "ADT_RUNTIME_DB_PASSWORD", "ADT_RUNTIME_DB_PASSWORD_FILE"].every(key => env[key] === undefined)) throw new Error("postgres_configuration_missing");
  const port = Number(portValue ?? "5432");
  if (!host?.trim() || !database?.trim() || !user?.trim() || !keyPath.startsWith("/") || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("postgres_configuration_invalid");
  }
  let password: string;
  try {
    password = secretValue("ADT_RUNTIME_DB_PASSWORD", env);
  } catch {
    throw new Error("postgres_configuration_invalid");
  }
  return { pool: { host, database, user, port, password }, keyPath };
}
