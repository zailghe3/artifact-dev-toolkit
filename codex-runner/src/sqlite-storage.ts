import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  access, constants, copyFile, lstat, mkdir, mkdtemp, open, readFile,
  readdir, realpath, rename, rm, stat, statfs, writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunnerConfiguration } from "./configuration.js";
import { filesystemFailure, SafeError } from "./errors.js";
import type { RunnerFailureCause, RunnerFailureEvidence } from "./runner-failure-contract.js";

export const BACKUP_ID = /^b-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/;
export const DATABASE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:sqlite|db)$/i;
const MANIFEST = "manifest.json";
const BOOTSTRAP_MARKER = ".adt-bootstrap-v1";
const BOOTSTRAP_PENDING = ".adt-bootstrap-pending";
const BACKUP_SCHEMA = 1;
const MAX_DATABASES = 64;
const MAX_DATABASE_SIZE = 16 * 1024 * 1024 * 1024;
type LocalStagePurpose = "bootstrap" | "backup" | "restore" | "pre-restore";
export function localStagingPrefix(sqliteHome: string, purpose: LocalStagePurpose) {
  return join(sqliteHome, `.adt-${purpose}-`);
}

export type FilesystemClass = "local" | "network" | "unknown";
export type StorageFailure = "no_sqlite_databases" | "sqlite_backup_failed" | "backup_verification_failed" | "sqlite_backup_insufficient_space";
export interface BackupMetadata {
  backupId: string;
  createdAt: string;
  runnerVersion: string;
  codexVersion: string;
  databases: { filename: string; size: number; sha256: string }[];
}
export type OmittedBackupSets={unreadable:number;invalid:number};
export interface SqliteStorageStatus {
  omittedBackupSets?:OmittedBackupSets;
  separateSqliteHomeConfigured: boolean;
  sqliteFilesystemClass: FilesystemClass;
  sqliteHomeReadable: boolean;
  sqliteHomeWritable: boolean;
  codexHomeFilesystemClass: FilesystemClass;
  backupDirectoryAvailable: boolean;
  backupDirectoryWritable: boolean;
  lastSuccessfulBackupAt?: string;
  lastBackupFailureCategory?: StorageFailure;
  lastBackupFailure?: RunnerFailureEvidence;
  latestBackupId?: string;
  retainedBackupCount: number;
  retention: number;
  operation: "idle" | "backup" | "restore";
  warning?: "network_filesystem_unsupported_for_sqlite" | "sqlite_home_not_separated" | "restore_recovery_required";
}

type Mount = { mountPoint: string; filesystemType: string };
export function parseMountInfo(text: string): Mount[] {
  return text.split("\n").flatMap((line) => {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    if (separator < 0 || !fields[4] || !fields[separator + 1]) return [];
    return [{ mountPoint: fields[4].replace(/\\040/g, " "), filesystemType: fields[separator + 1]! }];
  });
}
export function classifyFilesystem(path: string, mounts: Mount[]): FilesystemClass {
  const mount = mounts
    .filter((item) => path === item.mountPoint || path.startsWith(`${item.mountPoint.replace(/\/$/, "")}/`))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
  if (!mount) return "unknown";
  return /^(nfs|nfs4|cifs|smb|smbfs|9p|ceph|glusterfs|fuse\.sshfs)$/i.test(mount.filesystemType) ? "network" : "local";
}

async function usable(path: string, mode: number) {
  try { await access(path, mode); return true; } catch { return false; }
}
async function databases(path: string, missingIsEmpty = false) {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((item) => item.isFile() && DATABASE_FILENAME.test(item.name))
      .map((item) => item.name)
      .sort()
      .slice(0, MAX_DATABASES + 1);
  } catch (error) {
    if (missingIsEmpty && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
async function checksum(path: string) {
  const handle = await open(path, "r");
  const hash = createHash("sha256");
  try { for await (const chunk of handle.readableWebStream()) hash.update(Buffer.from(chunk)); }
  finally { await handle.close(); }
  return hash.digest("hex");
}
async function sqliteBackup(source: string, destination: string) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("sqlite3", [source, `.backup ${JSON.stringify(destination)}`], { stdio: ["ignore", "ignore", "ignore"] });
    child.once("error", error => reject(new SafeError("sqlite_backup_failed", 503, {
      failureCause: (error as NodeJS.ErrnoException).code === "ENOENT" ? "sqlite_backup_executable_missing" : "sqlite_backup_process_failed",
    })));
    child.once("exit", (code) => code === 0 ? resolve() : reject(new SafeError("sqlite_backup_failed", 503, {
      failureCause: "sqlite_backup_process_failed", ...(code !== null && code > 0 && code <= 255 ? { exitCode: code } : {}),
    })));
  });
}
async function safeBackupDirectory(root: string, id: string) {
  if (!BACKUP_ID.test(id)) throw new SafeError("invalid_backup_id", 400);
  const rootReal = await realpath(root);
  const candidate = join(root, id);
  let entry;
  try { entry = await lstat(candidate); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new SafeError("backup_inventory_unavailable", 503, {
      failureCause: filesystemFailure(error) ?? "backup_inventory_unavailable",
    });
  }
  if (!entry?.isDirectory() || entry.isSymbolicLink()) throw new SafeError("backup_not_found", 404);
  const resolved = await realpath(candidate);
  if (dirname(resolved) !== rootReal) throw new SafeError("invalid_backup_id", 400);
  return resolved;
}
function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}
function validTimestamp(value: unknown) { return typeof value === "string" && value.length <= 32 && Number.isFinite(Date.parse(value)); }
export function parseBackupMetadata(value: unknown, expectedId?: string): BackupMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_backup");
  const item = value as Record<string, unknown>;
  if (!exactKeys(item, ["backupId", "createdAt", "runnerVersion", "codexVersion", "databases"], ["schemaVersion"]) ||
      !BACKUP_ID.test(String(item.backupId)) || (expectedId && item.backupId !== expectedId) || !validTimestamp(item.createdAt) ||
      typeof item.runnerVersion !== "string" || item.runnerVersion.length > 64 ||
      typeof item.codexVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(item.codexVersion) ||
      !Array.isArray(item.databases) || item.databases.length < 1 || item.databases.length > MAX_DATABASES) throw new Error("invalid_backup");
  const seen = new Set<string>();
  const parsed = item.databases.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid_backup");
    const database = raw as Record<string, unknown>;
    if (!exactKeys(database, ["filename", "size", "sha256"]) || !DATABASE_FILENAME.test(String(database.filename)) ||
        seen.has(String(database.filename)) || !Number.isSafeInteger(database.size) || Number(database.size) < 0 ||
        Number(database.size) > MAX_DATABASE_SIZE || typeof database.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(database.sha256)) throw new Error("invalid_backup");
    seen.add(String(database.filename));
    return { filename: String(database.filename), size: Number(database.size), sha256: database.sha256 };
  });
  return { backupId: String(item.backupId), createdAt: String(item.createdAt), runnerVersion: item.runnerVersion, codexVersion: item.codexVersion, databases: parsed };
}

export interface BootstrapOperations {
  copyFile: typeof copyFile;
  rename: typeof rename;
  writeFile: typeof writeFile;
  remove?: typeof rm;
}
const defaultBootstrapOperations: BootstrapOperations = { copyFile, rename, writeFile };

/** App Server from the previous deployment must be stopped before this copy begins. */
export async function bootstrapLegacySqlite(config: RunnerConfiguration, operations: BootstrapOperations = defaultBootstrapOperations) {
  if (!config.sqliteHome) return;
  await mkdir(config.sqliteHome, { recursive: true, mode: 0o700 });
  const marker = join(config.sqliteHome, BOOTSTRAP_MARKER);
  const pending = join(config.sqliteHome, BOOTSTRAP_PENDING);
  let pendingExists = false;
  try { await lstat(pending); pendingExists = true; }
  catch (error) {
    if (filesystemFailure(error) !== "filesystem_missing") throw new SafeError("sqlite_bootstrap_failed",503,
      {origin:"executor",failureCause:filesystemFailure(error)??"sqlite_bootstrap_failed"});
  }
  if (pendingExists) throw new SafeError("sqlite_bootstrap_failed",503,
    {origin:"executor",failureCause:"sqlite_bootstrap_cleanup_failed"});
  const existing = await databases(config.sqliteHome);
  if (existing.length) return;
  let markerValue: string | undefined;
  try { markerValue = await readFile(marker, "utf8"); }
  catch (error) {
    if (filesystemFailure(error) !== "filesystem_missing") throw new SafeError("sqlite_bootstrap_failed",503,
      {origin:"executor",failureCause:filesystemFailure(error)??"sqlite_bootstrap_failed"});
  }
  if (markerValue === "legacy-copy-complete\n" || markerValue === "empty\n") return;
  if (markerValue !== undefined) throw new SafeError("sqlite_bootstrap_failed",503,{origin:"executor",failureCause:"sqlite_bootstrap_marker_invalid"});
  const legacy = await databases(config.codexHome, true);
  if (legacy.length > MAX_DATABASES) throw new SafeError("sqlite_bootstrap_failed",503,{origin:"executor",failureCause:"sqlite_bootstrap_failed"});
  if (!legacy.length) { await operations.writeFile(marker, "empty\n", { mode: 0o600, flag: "wx" }); return; }
  const stage = await mkdtemp(localStagingPrefix(config.sqliteHome, "bootstrap"));
  const promoted: string[] = [];
  const stagedNames: string[] = [];
  const remove = operations.remove ?? rm;
  let primary: RunnerFailureCause | undefined, cleanup: RunnerFailureCause | undefined;
  let pendingSaved = false;
  try {
    for (const name of legacy) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const source = join(config.codexHome, `${name}${suffix}`);
        if (await usable(source, constants.R_OK)) {
          const stagedName = `${name}${suffix}`;
          await operations.copyFile(source, join(stage, stagedName), constants.COPYFILE_EXCL);
          stagedNames.push(stagedName);
        }
      }
    }
    await operations.writeFile(pending, "pending\n", {mode:0o600,flag:"wx"});
    pendingSaved = true;
    for (const name of stagedNames) {
      await operations.rename(join(stage, name), join(config.sqliteHome, name));
      promoted.push(name);
    }
    const stagedMarker = join(stage, BOOTSTRAP_MARKER);
    await operations.writeFile(stagedMarker, "legacy-copy-complete\n", { mode: 0o600, flag: "wx" });
    await operations.rename(stagedMarker, marker);
    promoted.push(BOOTSTRAP_MARKER);
  } catch (error) {
    primary = filesystemFailure(error) ?? "sqlite_bootstrap_failed";
    for (const name of promoted.reverse()) {
      try { await remove(join(config.sqliteHome, name), { force: true }); }
      catch (failure) { cleanup ??= filesystemFailure(failure) ?? "sqlite_bootstrap_cleanup_failed"; }
    }
  }
  if(pendingSaved&&!cleanup){
    try{await remove(pending,{force:true})}catch(error){
      cleanup=filesystemFailure(error)??"sqlite_bootstrap_cleanup_failed";
      primary??="sqlite_bootstrap_cleanup_failed";
    }
  }
  try { await remove(stage, {recursive:true,force:true}); }
  catch (failure) { cleanup ??= filesystemFailure(failure) ?? "sqlite_bootstrap_cleanup_failed"; }
  if(primary) throw new SafeError("sqlite_bootstrap_failed",503,{origin:"executor",failureCause:primary,secondaryCause:cleanup});
  if(cleanup) console.error(JSON.stringify({event:"runner_sqlite_bootstrap_cleanup_failed",failureCause:cleanup}));
}

export class SqliteStorageManager {
  private operation: SqliteStorageStatus["operation"] = "idle";
  private lastFailure?: StorageFailure;
  private lastFailureEvidence?: RunnerFailureEvidence;
  private timer?: NodeJS.Timeout;
  private recoveryRequired = false;
  constructor(
    private readonly config: RunnerConfiguration,
    private readonly codexVersion: string,
    private readonly fileOperations: Pick<typeof import("node:fs/promises"), "copyFile" | "rename" | "rm" | "writeFile"> = { copyFile, rename, rm, writeFile },
  ) {}

  async initialize() {
    if (!this.config.sqliteHome) return;
    await mkdir(this.config.sqliteHome, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(this.config.sqliteHome, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(".adt-pre-restore-") &&
          await usable(join(this.config.sqliteHome, entry.name, ".adt-recovery-required"), constants.R_OK)) {
        this.recoveryRequired = true;
        this.operation = "restore";
        throw new Error("restore_recovery_required");
      }
    }
    const mounts = parseMountInfo(await readFile("/proc/self/mountinfo", "utf8").catch(() => ""));
    if (classifyFilesystem(this.config.sqliteHome, mounts) === "network") throw new Error("network_filesystem_unsupported_for_sqlite");
    await bootstrapLegacySqlite(this.config);
  }
  startScheduler() {
    if (!this.config.sqliteHome) return;
    this.timer = setInterval(() => void this.createBackup().catch(() => undefined), this.config.sqliteBackupIntervalMs);
    this.timer.unref();
  }
  stopScheduler() { if (this.timer) clearInterval(this.timer); }

  async inventory() {
    let entries;
    try {
      await mkdir(this.config.sqliteBackupRoot, { recursive: true, mode: 0o700 });
      entries = await readdir(this.config.sqliteBackupRoot, { withFileTypes: true });
    } catch (error) {
      throw new SafeError("backup_inventory_unavailable", 503, { failureCause: filesystemFailure(error) ?? "backup_inventory_unavailable" });
    }
    const result: BackupMetadata[] = [],omittedBackupSets:OmittedBackupSets={unreadable:0,invalid:0};
    for (const entry of entries) {
      if (!entry.isDirectory() || !BACKUP_ID.test(entry.name)) continue;
      try {
        const directory = await safeBackupDirectory(this.config.sqliteBackupRoot, entry.name);
        const raw = JSON.parse(await readFile(join(directory, MANIFEST), "utf8"));
        if(raw?.schemaVersion!==BACKUP_SCHEMA){omittedBackupSets.invalid++;continue}
        result.push(parseBackupMetadata(raw, entry.name));
      } catch(error) {
        if(filesystemFailure(error)||error instanceof SafeError&&error.code==="backup_inventory_unavailable")omittedBackupSets.unreadable++;
        else omittedBackupSets.invalid++;
      }
    }
    return {backups:result.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,365),omittedBackupSets};
  }

  async list():Promise<BackupMetadata[]>{return (await this.inventory()).backups}
  async status(backups?: BackupMetadata[],omittedBackupSets?:OmittedBackupSets): Promise<SqliteStorageStatus> {
    const mounts = parseMountInfo(await readFile("/proc/self/mountinfo", "utf8").catch(() => ""));
    const sqlitePath = this.config.sqliteHome ?? this.config.codexHome;
    const sqliteFilesystemClass = classifyFilesystem(sqlitePath, mounts);
    if(!backups){
      const observed=await this.inventory();
      backups=observed.backups;omittedBackupSets=observed.omittedBackupSets;
    }
    return {
      separateSqliteHomeConfigured: Boolean(this.config.sqliteHome), sqliteFilesystemClass,
      ...(omittedBackupSets&&(omittedBackupSets.invalid||omittedBackupSets.unreadable)?{omittedBackupSets}:{}),
      sqliteHomeReadable: await usable(sqlitePath, constants.R_OK), sqliteHomeWritable: await usable(sqlitePath, constants.W_OK),
      codexHomeFilesystemClass: classifyFilesystem(this.config.codexHome, mounts),
      backupDirectoryAvailable: await usable(this.config.sqliteBackupRoot, constants.R_OK),
      backupDirectoryWritable: await usable(this.config.sqliteBackupRoot, constants.W_OK),
      ...(backups[0] ? { lastSuccessfulBackupAt: backups[0].createdAt, latestBackupId: backups[0].backupId } : {}),
      ...(this.lastFailure ? { lastBackupFailureCategory: this.lastFailure } : {}),
      ...(this.lastFailureEvidence ? { lastBackupFailure: this.lastFailureEvidence } : {}),
      retainedBackupCount: backups.length, retention: this.config.sqliteBackupRetention, operation: this.operation,
      ...(this.recoveryRequired ? { warning: "restore_recovery_required" as const } :
        sqliteFilesystemClass === "network" ? { warning: "network_filesystem_unsupported_for_sqlite" as const } :
        !this.config.sqliteHome ? { warning: "sqlite_home_not_separated" as const } : {}),
    };
  }
  async createBackup(): Promise<BackupMetadata> {
    if (!this.config.sqliteHome) throw new SafeError("sqlite_home_not_configured", 409);
    if (this.operation !== "idle") throw new SafeError("runner_busy", 409);
    this.operation = "backup";
    let local: string | undefined;
    let durableStage: string | undefined;
    try {
      const names = await databases(this.config.sqliteHome);
      if (!names.length || names.length > MAX_DATABASES) throw new Error("no_sqlite_databases");
      const requiredBytes = (await Promise.all(names.map((name) => stat(join(this.config.sqliteHome!, name))))).reduce((sum, file) => sum + file.size, 0);
      const filesystem = await statfs(this.config.sqliteHome);
      if (Number(filesystem.bavail) * Number(filesystem.bsize) < requiredBytes) throw new Error("sqlite_backup_insufficient_space");
      local = await mkdtemp(localStagingPrefix(this.config.sqliteHome, "backup"));
      const createdAt = new Date().toISOString();
      const backupId = `b-${createdAt.replace(/[-:]/g, "").replace(/\.\d{3}/, "")}-${randomBytes(6).toString("hex")}`;
      for (const name of names) await sqliteBackup(join(this.config.sqliteHome, name), join(local, name));
      const records = [];
      for (const name of names) {
        const file = await stat(join(local, name));
        if (file.size > MAX_DATABASE_SIZE) throw new Error("sqlite_backup_failed");
        records.push({ filename: name, size: file.size, sha256: await checksum(join(local, name)) });
      }
      const manifest = { schemaVersion: BACKUP_SCHEMA, backupId, createdAt, runnerVersion: this.config.runnerVersion, codexVersion: this.codexVersion, databases: records };
      const backup = parseBackupMetadata(manifest, backupId);
      await mkdir(this.config.sqliteBackupRoot, { recursive: true, mode: 0o700 });
      durableStage = join(this.config.sqliteBackupRoot, `.staging-${backupId}`);
      await mkdir(durableStage, { mode: 0o700 });
      for (const record of records) {
        await copyFile(join(local, record.filename), join(durableStage, record.filename), constants.COPYFILE_EXCL);
        if (await checksum(join(durableStage, record.filename)) !== record.sha256) throw new Error("backup_verification_failed");
      }
      await writeFile(join(durableStage, MANIFEST), `${JSON.stringify(manifest)}\n`, { mode: 0o600, flag: "wx" });
      await rename(durableStage, join(this.config.sqliteBackupRoot, backupId));
      durableStage = undefined;
      this.lastFailure = undefined;
      this.lastFailureEvidence = undefined;
      try { await this.prune(); }
      catch (error) {
        this.lastFailureEvidence = { origin: "runner", failureCause: "sqlite_backup_retention_failed", secondaryCause: filesystemFailure(error) };
      }
      return backup;
    } catch (error) {
      const category = error instanceof Error && ["no_sqlite_databases", "sqlite_backup_failed", "backup_verification_failed", "sqlite_backup_insufficient_space"].includes(error.message) ? error.message as StorageFailure : "sqlite_backup_failed";
      const causes: Record<StorageFailure, RunnerFailureCause> = { no_sqlite_databases: "sqlite_backup_source_empty",
        sqlite_backup_failed: "sqlite_backup_failed", backup_verification_failed: "sqlite_backup_verification_failed",
        sqlite_backup_insufficient_space: "sqlite_backup_insufficient_space" };
      this.lastFailure = category;
      const details = error instanceof SafeError ? error.details : {};
      const evidence: RunnerFailureEvidence = { ...details, origin: "runner", failureCause: details.failureCause ?? filesystemFailure(error) ?? causes[category] };
      this.lastFailureEvidence = evidence;
      throw new SafeError(category === "sqlite_backup_insufficient_space" ? category : "sqlite_backup_failed", 503, evidence);
    } finally {
      let cleanupFailure: RunnerFailureCause | undefined;
      for (const path of [local, durableStage]) if (path) {
        try { await this.fileOperations.rm(path, { recursive: true, force: true }); }
        catch { cleanupFailure = "sqlite_backup_cleanup_failed"; }
      }
      this.operation = "idle";
      if (cleanupFailure) {
        if (this.lastFailureEvidence) this.lastFailureEvidence.secondaryCause ??= cleanupFailure;
        else this.lastFailureEvidence = { origin: "runner", failureCause: cleanupFailure };
      }
    }
  }
  private async prune() {
    for (const backup of (await this.list()).slice(this.config.sqliteBackupRetention))
      await rm(await safeBackupDirectory(this.config.sqliteBackupRoot, backup.backupId), { recursive: true });
  }
  async restore(id: string | "latest", hooks: { closeAndWait: () => Promise<void>; ready: () => Promise<boolean> }) {
    if (!this.config.sqliteHome) throw new SafeError("sqlite_home_not_configured", 409);
    if (this.operation !== "idle") throw new SafeError("runner_busy", 409);
    this.operation = "restore";
    let safety: string | undefined;
    let stage: string | undefined;
    let movedCurrent = false;
    let restoreFailed = false;
    try {
      const selected = id === "latest" ? (await this.list())[0]?.backupId : id;
      if (!selected) throw new SafeError("backup_not_found", 404);
      const directory = await safeBackupDirectory(this.config.sqliteBackupRoot, selected);
      const raw = JSON.parse(await readFile(join(directory, MANIFEST), "utf8"));
      if (raw.schemaVersion !== BACKUP_SCHEMA) throw new SafeError("invalid_backup", 409);
      const manifest = parseBackupMetadata(raw, selected);
      for (const database of manifest.databases) {
        const source = join(directory, database.filename);
        if (await checksum(source) !== database.sha256 || (await stat(source)).size !== database.size) throw new SafeError("invalid_backup", 409);
      }
      stage = await mkdtemp(localStagingPrefix(this.config.sqliteHome, "restore"));
      for (const database of manifest.databases) await copyFile(join(directory, database.filename), join(stage, database.filename), constants.COPYFILE_EXCL);
      try { await hooks.closeAndWait(); }
      catch { throw new SafeError("app_server_shutdown_unconfirmed", 503); }
      safety = await mkdtemp(localStagingPrefix(this.config.sqliteHome, "pre-restore"));
      const preRestoreSafety = safety;
      const originalNames = (await readdir(this.config.sqliteHome)).filter((name) => DATABASE_FILENAME.test(name) || name.endsWith("-wal") || name.endsWith("-shm"));
      const movedNames: string[] = [];
      try {
        for (const name of originalNames) {
          await this.fileOperations.rename(join(this.config.sqliteHome, name), join(preRestoreSafety, name));
          movedNames.push(name);
        }
      } catch(primary) {
        const cause=filesystemFailure(primary)??"sqlite_restore_failed";
        try {
          for (const name of movedNames.reverse()) await this.fileOperations.rename(join(preRestoreSafety, name), join(this.config.sqliteHome, name));
          await this.fileOperations.rm(preRestoreSafety, { recursive: true, force: true });
          safety = undefined;
          throw new SafeError("restore_failed_rolled_back",503,{failureCause:cause});
        } catch (rollbackError) {
          if (rollbackError instanceof SafeError && rollbackError.code === "restore_failed_rolled_back") throw rollbackError;
          this.recoveryRequired = true;
          this.operation = "restore";
          await this.fileOperations.writeFile(join(preRestoreSafety, ".adt-recovery-required"), "restore rollback incomplete\n", { mode: 0o600 }).catch(() => undefined);
          throw new SafeError("restore_rollback_failed",503,{failureCause:cause,secondaryCause:filesystemFailure(rollbackError)??"sqlite_rollback_failed"});
        }
      }
      movedCurrent = true;
      for (const database of manifest.databases) await this.fileOperations.rename(join(stage, database.filename), join(this.config.sqliteHome, database.filename));
      if (!await hooks.ready()) throw new Error("restore_readiness_failed");
      return { backupId: selected, rollbackOccurred: false };
    } catch (error) {
      restoreFailed = true;
      const cause=filesystemFailure(error)??(error instanceof Error&&error.message==="restore_readiness_failed"?"sqlite_restore_readiness_failed":"sqlite_restore_failed");
      if (movedCurrent && safety) {
        const safetyDirectory = safety;
        try { await hooks.closeAndWait(); }
        catch {
          this.recoveryRequired = true;
          this.operation = "restore";
          await this.fileOperations.writeFile(join(safetyDirectory, ".adt-recovery-required"), "restore rollback incomplete\n", { mode: 0o600 }).catch(() => undefined);
          throw new SafeError("restore_rollback_failed",503,{failureCause:cause,secondaryCause:"sqlite_rollback_shutdown_failed"});
        }
        try {
          for (const name of await readdir(this.config.sqliteHome)) {
            if (DATABASE_FILENAME.test(name) || name.endsWith("-wal") || name.endsWith("-shm")) await this.fileOperations.rm(join(this.config.sqliteHome, name), { force: true });
          }
          for (const name of await readdir(safetyDirectory)) await this.fileOperations.copyFile(join(safetyDirectory, name), join(this.config.sqliteHome, name), constants.COPYFILE_EXCL);
          if (!await hooks.ready()) throw new Error("rollback_readiness_failed");
          await this.fileOperations.rm(safety, { recursive: true, force: true });
          safety = undefined;
          throw new SafeError("restore_failed_rolled_back",503,{failureCause:cause});
        } catch (rollbackError) {
          if (rollbackError instanceof SafeError && rollbackError.code === "restore_failed_rolled_back") throw rollbackError;
          this.recoveryRequired = true;
          this.operation = "restore";
          await this.fileOperations.writeFile(join(safetyDirectory, ".adt-recovery-required"), "restore rollback incomplete\n", { mode: 0o600 }).catch(() => undefined);
          throw new SafeError("restore_rollback_failed",503,{failureCause:cause,secondaryCause:filesystemFailure(rollbackError)??
            (rollbackError instanceof Error&&rollbackError.message==="rollback_readiness_failed"?"sqlite_rollback_readiness_failed":"sqlite_rollback_failed")});
        }
      }
      throw error;
    } finally {
      let cleanupFailure: SafeError | undefined;
      const remaining = [stage, this.recoveryRequired ? undefined : safety];
      for (const directory of remaining) {
        if (!directory) continue;
        try {
          await this.fileOperations.rm(directory, { recursive: true, force: true });
        } catch (error) {
          const details = {
            origin: "executor" as const, failureCause: filesystemFailure(error) ?? "sqlite_restore_cleanup_failed" as const,
            incidentId: randomUUID(),
          };
          console.error(JSON.stringify({ event: "sqlite_restore_cleanup_failed", ...details }));
          cleanupFailure ??= new SafeError("sqlite_restore_cleanup_failed", 503, details);
        }
      }
      if (cleanupFailure && !restoreFailed) throw cleanupFailure;
      if (!this.recoveryRequired && !cleanupFailure) this.operation = "idle";
    }
  }
}
