import { DELEGATED_STEP_PREFIX } from "./agent-team-contract.ts";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import { inTransaction, type Pool } from "./postgres.js";
import { FILE_EXTRACTION_REVISION, imageTypes, MAX_IMAGE_BYTES, MAX_TURN_IMAGE_BYTES, MAX_FILE_BYTES, type FileAdmission, type FileCommand, type FileDetail, type FileFailureCode, type FilePage,
  type FileReservation, type FileSelection, type FileVersion, type LibraryFile, type ProviderImage, type RunFileAuthority } from "./file-contract.ts";
import { bytesMatch, FileFailure, storageFailure, type StorageConfiguration } from "./object-storage.js";
import type { extractFile } from "./file-extraction.js";

type Scope = { repositoryId: number; actorId: number };
type FileRow = { id: string; creator_id: string; revision: number; status: LibraryFile["status"]; modified_at: Date;
  name: string; category: string | null; description: string | null; tags: string[]; current_version_id: string | null };
type VersionRow = { id: string; file_id: string; version: number; filename: string; extension: string; size: number; sha256: string;
  has_text?: boolean; extracted_text?: string | null;
  media_type: string; status: FileVersion["status"]; extraction: FileVersion["extraction"]; created_at: Date | string;
  creator_id: string; source: FileVersion["source"]; failure: FileFailureCode | null; object_key: string; operation_token: string | null; operation_expires_at: Date | null;
  extracted_bytes?: number; extraction_revision?: number };
type Extraction = Awaited<ReturnType<typeof extractFile>>;
type CodexDeliverable={filename:string;mediaType:string;size:number;sha256:string;base64:string};
type CodexDelivery={status:"ready";files:CodexDeliverable[];digest:string}|{status:"collection_failed"};
type CodexActivation = { activationId: string; iteration: number; attempt: number; jobId: string };
type CodexDeliveryReceipt = { manifest_sha256: string; registered_at: Date | null; runner_acknowledged_at: Date | null; file_count: number };
export type CodexFileService = Pick<FileService, "originalsForCodex" | "registerCodexDelivery" |
  "registeredCodexDelivery" | "recordCodexDeliveryAcknowledgement">;
type Query = Pick<Pool, "query">;

const versionView = (v: VersionRow): FileVersion => ({
  id: v.id, fileId: v.file_id, version: v.version, filename: v.filename, extension: v.extension,
  hasText: v.has_text ?? Boolean(v.extracted_text), size: v.size, sha256: v.sha256,
  mediaType: v.media_type, status: v.status, extraction: v.extraction,
  image: ["image/jpeg", "image/png", "image/webp"].includes(v.media_type), createdAt: new Date(v.created_at).toISOString(),
  creatorId: Number(v.creator_id), source: v.source, failure: v.failure,
  recoverAfter: v.operation_expires_at ? new Date(v.operation_expires_at).toISOString() : null,
  extractedBytes: v.extracted_bytes ?? Buffer.byteLength(v.extracted_text ?? ""),
  extractionRevision: v.extraction_revision ?? undefined,
});
const fileView = (f: FileRow, current: VersionRow | null): LibraryFile => ({
  id: f.id, creatorId: Number(f.creator_id), revision: f.revision, status: f.status, modifiedAt: f.modified_at.toISOString(),
  name: f.name, category: f.category, description: f.description, tags: f.tags, current: current ? versionView(current) : null,
});
const missing = () => new FileFailure("file_not_found");
const conflict = () => new FileFailure("file_conflict");

async function temporary<T>(fn: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "adt-file-"));
  try { return await fn(join(directory, "content")); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

async function spool(source: Readable, path: string | undefined, size: number, expected: string, signal: AbortSignal,
  code: FileFailureCode) {
  let length = 0;
  const hash = createHash("sha256");
  const integrity = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      length += chunk.length;
      if (length > size) return callback(new FileFailure(code));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const destination = path ? createWriteStream(path, { flags: "wx", mode: 0o600 }) :
    new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  await pipeline(source, integrity, destination, { signal });
  if (length !== size || hash.digest("hex") !== expected) throw new FileFailure(code);
}

function extract(path: string, filename: string, size: number): Promise<Extraction> {
  return new Promise(resolve => {
    const worker = new Worker(new URL("./file-extraction.js", import.meta.url), {
      workerData: { path, filename, size }, resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 3 },
      stdout: true, stderr: true,
    });
    // Extractors may print document-controlled parser messages.
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const finish = (result: Extraction) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().then(() => resolve(result), () => resolve(result));
    };
    const timer = setTimeout(() => finish({ mediaType: "application/octet-stream", extraction: "limited" }), 8000);
    worker.once("message", finish);
    const failed = () => finish({ mediaType: "application/octet-stream", extraction: "failed" });
    worker.once("error", failed);
    worker.once("exit", failed);
  });
}

export class FileService {
  private activeTransfers = 0;
  constructor(private readonly pool: Pool, private readonly configuration: StorageConfiguration) {}
  get limit() { return this.configuration.settings?.maxFileBytes ?? MAX_FILE_BYTES; }
  private get storage() {
    if (!this.configuration.adapter) throw new FileFailure(this.configuration.failure ?? "storage_not_configured");
    return this.configuration.adapter;
  }
  private async transfer<T>(execute: () => Promise<T>) {
    if (this.activeTransfers >= 4) throw new FileFailure("storage_busy");
    this.activeTransfers++;
    try { return await execute(); }
    finally { this.activeTransfers--; }
  }
  private async file(scope: Scope, id: string, db: Query = this.pool, lock = false) {
    const result = await db.query<FileRow>(`SELECT * FROM files WHERE repository_id=$1 AND id=$2
      AND status NOT IN ('deleting','deleted') ${lock ? "FOR UPDATE" : ""}`, [scope.repositoryId, id]);
    if (!result.rows[0]) throw missing();
    return result.rows[0];
  }
  private async version(scope: Scope, selection: FileSelection, db: Query = this.pool, lock = false) {
    const result = await db.query<VersionRow>(`SELECT * FROM file_versions
      WHERE repository_id=$1 AND file_id=$2 AND id=$3 ${lock ? "FOR UPDATE" : ""}`, [scope.repositoryId, selection.id, selection.versionId]);
    if (!result.rows[0]) throw missing();
    return result.rows[0];
  }
  private requireOwner(scope: Scope, file: FileRow) {
    if (Number(file.creator_id) !== scope.actorId) throw new FileFailure("forbidden");
  }

  async command(scope: Scope, command: FileCommand) {
    switch (command.action) {
      case "list": return this.list(scope, command);
      case "get": return this.detail(scope, command.id, command.beforeVersion);
      case "excerpt": {
        await this.file(scope, command.selection.id);
        const row = (await this.pool.query<{ extracted_text: string | null; extraction: FileVersion["extraction"] }>(`SELECT extracted_text,extraction FROM file_versions
          WHERE repository_id=$1 AND file_id=$2 AND id=$3 AND status='available'`,
        [scope.repositoryId, command.selection.id, command.selection.versionId])).rows[0];
        if (!row?.extracted_text) throw missing();
        return { text: row.extracted_text, limited: row.extraction === "limited" };
      }
      case "reserve": return this.reserve(scope, command.upload);
      case "recover-upload": return this.recoverUpload(scope, command.selection);
      case "discard-upload": return this.discardUpload(scope, command.selection);
      case "metadata":
      case "archive":
      case "restore":
      case "delete": return this.change(scope, command);
      case "readiness": return this.readiness(scope);
      case "validate": return this.validate(scope);
      case "reconcile": return this.reconcile(scope);
    }
  }

  private async list(scope: Scope, input: Extract<FileCommand, { action: "list" }>): Promise<FilePage> {
    const order = { name: "lower(f.name),f.id", modified: "f.modified_at DESC,f.id", size: "v.size DESC NULLS LAST,f.id" }[input.sort];
    const query = input.query.replace(/[\\%_]/g, "\\$&");
    const result = await this.pool.query<FileRow & { current: VersionRow | null }>(`SELECT f.*, CASE WHEN v.id IS NOT NULL THEN (row_to_json(v)::jsonb - 'extracted_text' - 'object_key' - 'operation_token') ||
      jsonb_build_object('has_text',v.extracted_text IS NOT NULL,'extracted_bytes',coalesce(octet_length(v.extracted_text),0)) END AS current
      FROM files f LEFT JOIN file_versions v ON v.id=f.current_version_id
      WHERE f.repository_id=$1 AND f.status NOT IN ('deleting','deleted')
        AND ($2='all' OR ($2='active' AND f.status<>'archived') OR ($2='archived' AND f.status='archived'))
        AND ($3='' OR f.name ILIKE '%'||$3||'%' OR f.description ILIKE '%'||$3||'%' OR f.category ILIKE '%'||$3||'%'
          OR array_to_string(f.tags,' ') ILIKE '%'||$3||'%')
        AND ($5='all' OR $5='image' AND v.media_type LIKE 'image/%'
          OR $5='document' AND v.media_type NOT LIKE 'image/%' AND v.media_type <> 'application/octet-stream'
          OR $5='binary' AND v.media_type='application/octet-stream')
      ORDER BY ${order} LIMIT 31 OFFSET $4`, [scope.repositoryId, input.state, query, input.offset, input.media]);
    return { files: result.rows.slice(0, 30).map(row => fileView(row, row.current)),
      nextOffset: result.rows.length > 30 ? input.offset + 30 : null, maxFileBytes: this.limit };
  }

  private async detail(scope: Scope, id: string, beforeVersion?: number): Promise<FileDetail> {
    const file = await this.file(scope, id);
    const [versions, uses, current] = await Promise.all([
      this.pool.query<VersionRow>(`SELECT id,file_id,version,filename,extension,size,sha256,media_type,status,extraction,created_at,
        creator_id,source,failure,operation_expires_at,extraction_revision,
        COALESCE(octet_length(extracted_text),0) AS extracted_bytes,extracted_text IS NOT NULL AS has_text FROM file_versions
        WHERE repository_id=$1 AND file_id=$2 AND ($3::int IS NULL OR version<$3) ORDER BY version DESC LIMIT 31`,
      [scope.repositoryId, id, beforeVersion ?? null]),
      this.pool.query<FileDetail["uses"][number]>(`SELECT run_id AS "runId",conversation_id AS "conversationId",
        version_id AS "versionId" FROM file_execution_inputs WHERE repository_id=$1 AND file_id=$2 ORDER BY run_id DESC LIMIT 100`,
      [scope.repositoryId, id]),
      file.current_version_id ? this.version(scope, { id, versionId: file.current_version_id }) : null,
    ]);
    return { ...fileView(file, current), versions: versions.rows.slice(0, 30).map(versionView), uses: uses.rows,
      nextVersionBefore: versions.rows.length > 30 ? versions.rows[29].version : null };
  }

  private async reserve(scope: Scope, input: FileAdmission): Promise<FileReservation> {
    void this.storage;
    if (input.size > this.limit) throw new FileFailure("file_size_limit");
    return inTransaction(this.pool, async db => {
      // Serialise retries by authenticated repository, actor and request ID across Runtime replicas.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`file:${scope.repositoryId}:${scope.actorId}:${input.requestId}`]);
      const { rows: [prior] } = await db.query<VersionRow>(`SELECT * FROM file_versions
        WHERE repository_id=$1 AND creator_id=$2 AND request_id=$3`, [scope.repositoryId, scope.actorId, input.requestId]);
      if (prior) {
        if (input.fileId && input.fileId !== prior.file_id || input.filename !== prior.filename || input.sha256 !== prior.sha256 ||
          input.size !== prior.size || input.source !== prior.source) throw conflict();
        const file = await this.file(scope, prior.file_id, db, true);
        const current = await this.version(scope, { id: file.id, versionId: prior.id }, db, true);
        if (current.status === "failed" && ["pending", "available", "failed"].includes(file.status) &&
          !(await db.query("SELECT 1 FROM file_versions WHERE file_id=$1 AND version>$2 LIMIT 1", [file.id, prior.version])).rowCount) {
          await this.retire(db, scope.repositoryId, current.object_key);
          await db.query(`UPDATE file_versions SET status='pending',object_key=$2,failure=NULL,
            operation_token=NULL,operation_expires_at=NULL,modified_at=now() WHERE id=$1 AND status='failed'`,
          [prior.id, this.attemptKey(scope, prior.id)]);
          await db.query("UPDATE files SET status='pending',revision=revision+1,modified_at=now() WHERE id=$1 AND status='failed'", [file.id]);
          return { id: prior.file_id, versionId: prior.id, status: "pending" };
        }
        if (current.status === "deleted") throw missing();
        return { id: prior.file_id, versionId: prior.id, status: current.status };
      }
      const id = input.fileId ?? randomUUID();
      const versionId = randomUUID();
      if (input.fileId) {
        const existing = await this.file(scope, id, db, true);
        this.requireOwner(scope, existing);
        if (existing.status !== "available" && existing.status !== "failed") throw conflict();
        if ((await db.query("SELECT 1 FROM file_versions WHERE file_id=$1 AND status IN ('pending','uploading','uncertain') LIMIT 1", [id])).rowCount)
          throw conflict();
      } else {
        await db.query("INSERT INTO files(id,repository_id,creator_id,name,status) VALUES($1,$2,$3,$4,'pending')",
          [id, scope.repositoryId, scope.actorId, [...input.filename].slice(0, 200).join("")]);
      }
      await db.query(`INSERT INTO file_versions(id,file_id,repository_id,creator_id,request_id,version,filename,extension,size,sha256,object_key,status,source)
        SELECT $1,$2,$3,$4,$5,COALESCE(MAX(version),0)+1,$6,$7,$8,$9,$10,'pending',$11 FROM file_versions WHERE file_id=$2`,
      [versionId, id, scope.repositoryId, scope.actorId, input.requestId, input.filename,
        extname(input.filename).slice(1, 33).toLowerCase(), input.size, input.sha256, this.attemptKey(scope, versionId), input.source]);
      return { id, versionId, status: "pending" };
    });
  }

  private attemptKey(scope: Scope, versionId: string) {
    return `files/${scope.repositoryId}/${versionId}-${randomUUID()}`;
  }

  private async retire(db: Query, repositoryId: number, key: string) {
    await db.query("INSERT INTO file_retired_objects(object_key,repository_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [key, repositoryId]);
  }

  private async claim(scope: Scope, selection: FileSelection, checksum: string) {
    return inTransaction(this.pool, async db => {
      const file = await this.file(scope, selection.id, db, true);
      this.requireOwner(scope, file);
      const version = await this.version(scope, selection, db, true);
      if (Number(version.creator_id) !== scope.actorId || version.sha256 !== checksum) throw new FileFailure("file_checksum_mismatch");
      if (version.status === "available") return version;
      if (version.size > this.limit) throw new FileFailure("file_size_limit");
      if (version.status !== "pending" || file.status === "archived") throw conflict();
      const token = randomUUID();
      const result = await db.query<VersionRow>(`UPDATE file_versions SET status='uploading',operation_token=$2,
        operation_expires_at=clock_timestamp()+interval '5 minutes',modified_at=now() WHERE id=$1 RETURNING *`, [version.id, token]);
      return result.rows[0];
    });
  }

  private async available(scope: Scope, version: VersionRow, result: Extraction) {
    await inTransaction(this.pool, async db => {
      const file = await this.file(scope, version.file_id, db, true);
      const updated = await db.query(`UPDATE file_versions SET status='available',media_type=$2,extraction=$3,
        extracted_text=$4,extraction_revision=$5,failure=NULL,operation_token=NULL,operation_expires_at=NULL,modified_at=now()
        WHERE id=$1 AND status=$6 AND operation_token=$7 AND operation_expires_at>clock_timestamp() AND object_key=$8`,
      [version.id, result.mediaType, result.extraction, result.text ?? null, FILE_EXTRACTION_REVISION,
        version.status, version.operation_token, version.object_key]);
      if (!updated.rowCount || file.status === "archived") throw conflict();
      await db.query("UPDATE files SET status='available',current_version_id=$2,revision=revision+1,modified_at=now() WHERE id=$1",
        [file.id, version.id]);
    });
  }

  private async settleFailure(scope: Scope, version: VersionRow, code: FileFailureCode, retryAfterSeconds?: number) {
    return inTransaction(this.pool, async db => {
      await db.query("SELECT id FROM files WHERE repository_id=$1 AND id=$2 FOR UPDATE", [scope.repositoryId, version.file_id]);
      const result = await db.query(`UPDATE file_versions SET status=$2,failure=$3,modified_at=now(),operation_token=NULL,
        operation_expires_at=CASE WHEN $4::integer IS NULL THEN NULL
          ELSE clock_timestamp()+$4 * interval '1 second' END
        WHERE id=$1 AND status=$5 AND operation_token=$6 AND operation_expires_at>clock_timestamp() AND object_key=$7`,
      [version.id, retryAfterSeconds === undefined ? "failed" : "uncertain", code, retryAfterSeconds ?? null,
        version.status, version.operation_token, version.object_key]);
      if (!result.rowCount) return false;
      if (retryAfterSeconds === undefined) {
        await this.retire(db, scope.repositoryId, version.object_key);
        await db.query("UPDATE files SET status='failed',revision=revision+1,modified_at=now() WHERE id=$1 AND status='pending'", [version.file_id]);
      }
      return true;
    });
  }

  private async checkUploadClaim(version: VersionRow, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!(await this.pool.query(`SELECT 1 FROM file_versions WHERE id=$1 AND status='uploading'
      AND operation_token=$2 AND object_key=$3 AND operation_expires_at>clock_timestamp()`,
    [version.id, version.operation_token, version.object_key])).rowCount) throw conflict();
  }

  async upload(scope: Scope, selection: FileSelection, checksum: string, source: Readable, signal: AbortSignal, expectedMediaType?: string) {
    const storage = this.storage;
    return this.transfer(async () => {
      const version = await this.claim(scope, selection, checksum);
      if (version.status === "available") return versionView(version);
      let enteredStorage = false;
      try {
        await temporary(async path => {
          await spool(source, path, version.size, checksum, signal, "file_checksum_mismatch");
          const expectedExtraction = expectedMediaType ? await extract(path,version.filename,version.size) : undefined;
          if(expectedExtraction&&(expectedExtraction.mediaType!==expectedMediaType||expectedExtraction.extraction==="failed"))
            throw new FileFailure("file_checksum_mismatch");
          await this.checkUploadClaim(version, signal);
          enteredStorage = true;
          await storage.put(version.object_key, path, version.size, checksum, signal);
          const observed = await storage.info(version.object_key, signal);
          if (observed.size !== version.size || observed.sha256 !== checksum) throw new FileFailure("storage_object_corrupt");
          await this.verified(version, undefined, signal);
          const extraction = expectedExtraction ?? await extract(path, version.filename, version.size);
          await this.available(scope, version, extraction);
        });
        return versionView(await this.version(scope, selection));
      } catch (error) {
        const failure = enteredStorage ? storageFailure(error) :
          error instanceof FileFailure ? error : new FileFailure("file_checksum_mismatch");
        await this.settleFailure(scope, version, failure.code, enteredStorage ? 300 : undefined).catch(() => undefined);
        throw failure;
      }
    });
  }

  private async verified(version: VersionRow, path: string | undefined, signal: AbortSignal) {
    const object = await this.storage.get(version.object_key, signal);
    if (object.size !== version.size || object.sha256 !== version.sha256) {
      object.body.destroy();
      throw new FileFailure("storage_object_corrupt");
    }
    await spool(object.body, path, version.size, version.sha256, signal, "storage_object_corrupt");
  }

  async download(scope: Scope, selection: FileSelection, signal: AbortSignal,
    send: (version: FileVersion, content: Readable) => Promise<void>) {
    return this.transfer(async () => {
      const version = await this.version(scope, selection);
      await this.file(scope, selection.id);
      if (version.status !== "available") throw missing();
      try {
        await temporary(async path => {
          await this.verified(version, path, signal);
          const body = createReadStream(path);
          if (version.failure) await this.pool.query("UPDATE file_versions SET failure=NULL WHERE id=$1 AND status='available'", [version.id]);
          try { await send(versionView(version), body); }
          finally { body.destroy(); }
        });
      } catch (error) {
        const failure = storageFailure(error);
        if (["storage_object_missing", "storage_object_corrupt"].includes(failure.code))
          await this.pool.query("UPDATE file_versions SET failure=$2 WHERE id=$1 AND status='available'", [version.id, failure.code]).catch(() => undefined);
        throw failure;
      }
    });
  }

  async imagesForRun(authority: RunFileAuthority): Promise<ProviderImage[]> {
    const delegated = authority.nodeId.startsWith(DELEGATED_STEP_PREFIX);
    const versions = await this.pool.query<VersionRow>(`SELECT v.* FROM file_execution_inputs i
      JOIN file_execution_agents a ON a.run_id=i.run_id
      JOIN workflow_runs r ON r.id=i.run_id AND r.repository_id=i.repository_id
      ${delegated ? `JOIN agent_delegations d ON d.run_id=r.id AND d.root_node_id=a.node_id AND d.generation=r.workflow_generation
        AND d.file_refs @> jsonb_build_array(jsonb_build_object('id',i.file_id::text,'versionId',i.version_id::text))
        JOIN workflow_step_attempts s ON s.run_id=r.id AND s.step_id=d.node_id AND s.iteration=1 AND s.attempt=1 AND s.status='starting'` : ""}
      JOIN file_versions v ON v.repository_id=i.repository_id AND v.file_id=i.file_id AND v.id=i.version_id
      WHERE i.run_id=$1 AND ${delegated ? "d.node_id=$2 AND r.cancel_requested_at IS NULL AND r.failure_code IS NULL" : "a.node_id=$2"}
        AND r.workflow_generation=$3 AND r.status='running'
        AND i.mode='image' AND v.status='available' ORDER BY i.position`, [authority.runId, authority.nodeId, authority.generation]);
    if (!versions.rows.length) throw new FileFailure("file_not_found");
    if (versions.rows.reduce((total, version) => total + version.size, 0) > MAX_TURN_IMAGE_BYTES)
      throw new FileFailure("file_size_limit");
    return this.transfer(async () => {
      const signal = AbortSignal.timeout(20_000);
      const images: ProviderImage[] = [];
      for (const version of versions.rows) {
        const mediaType = imageTypes.find(type => type === version.media_type);
        if (!mediaType || version.size > MAX_IMAGE_BYTES) throw new FileFailure("storage_object_corrupt");
        images.push(await temporary(async path => {
          await this.verified(version, path, signal);
          return { mediaType, base64: (await readFile(path)).toString("base64") };
        }));
      }
      return images;
    });
  }

  async originalsForCodex(authority: RunFileAuthority, activation: { iteration: number; attempt: number }) {
    const delegated = authority.nodeId.startsWith(DELEGATED_STEP_PREFIX);
    const versions = await this.pool.query<VersionRow>(`SELECT v.* FROM file_execution_inputs i
      JOIN file_execution_agents a ON a.run_id=i.run_id
      JOIN workflow_runs r ON r.id=i.run_id AND r.repository_id=i.repository_id
      ${delegated ? `JOIN agent_delegations d ON d.run_id=r.id AND d.root_node_id=a.node_id AND d.generation=r.workflow_generation
        AND d.file_refs @> jsonb_build_array(jsonb_build_object('id',i.file_id::text,'versionId',i.version_id::text))` : ""}
      JOIN workflow_step_attempts s ON s.run_id=r.id AND s.step_id=${delegated ? "d.node_id" : "a.node_id"}
      JOIN file_versions v ON v.repository_id=i.repository_id AND v.file_id=i.file_id AND v.id=i.version_id
      WHERE i.run_id=$1 AND s.step_id=$2 AND r.workflow_generation=$3 AND r.status='running'
        AND r.cancel_requested_at IS NULL AND s.iteration=$4 AND s.attempt=$5 AND s.status='starting'
        AND i.mode='original' AND NOT i.requested_excerpt AND NOT i.shortened AND v.status='available'
      ORDER BY i.position`, [authority.runId, authority.nodeId, authority.generation, activation.iteration, activation.attempt]);
    if (!versions.rows.length) throw missing();
    if (versions.rows.length > 8 || versions.rows.reduce((total, version) => total + version.size, 0) > 12 * 1024 * 1024)
      throw new FileFailure("file_size_limit");
    return this.transfer(async () => {
      const signal = AbortSignal.timeout(45_000);
      const result = [];
      for (const version of versions.rows) {
        result.push(await temporary(async path => {
          await this.verified(version, path, signal);
          return { id: version.file_id, versionId: version.id, filename: version.filename,
            sha256: version.sha256, size: version.size, base64: (await readFile(path)).toString("base64") };
        }));
      }
      return result;
    });
  }

  private codexDeliveryScope(authority: RunFileAuthority, activation: CodexActivation) {
    return [authority.runId, authority.nodeId, activation.iteration, activation.attempt, authority.generation,
      activation.activationId, activation.jobId] as const;
  }

  private async codexDeliveryReceipt(authority: RunFileAuthority, activation: CodexActivation, repositoryId: number) {
    const {rows:[receipt]}=await this.pool.query<CodexDeliveryReceipt>(`SELECT manifest_sha256,registered_at,runner_acknowledged_at,file_count FROM codex_delivery_receipts
      WHERE run_id=$1 AND node_id=$2 AND iteration=$3 AND attempt=$4 AND generation=$5 AND activation_id=$6 AND job_id=$7 AND repository_id=$8`,
    [...this.codexDeliveryScope(authority,activation),repositoryId]);
    return receipt;
  }

  private async persistCodexDeliveryState(authority: RunFileAuthority, activation: CodexActivation, repositoryId: number,
    state: "codex_collection_complete" | "codex_collection_lost") {
    await this.pool.query(`UPDATE workflow_step_attempts SET provider_state=$9
      WHERE run_id=$1 AND step_id=$2 AND iteration=$3 AND attempt=$4 AND graph_activation_id=$6 AND provider_task_id=$7
      AND (provider_state IN ('codex_collection_pending','codex_collection_recoverable','codex_collection_failed')
        OR ($9='codex_collection_complete' AND provider_state='codex_collection_lost'))
      AND EXISTS (SELECT 1 FROM workflow_runs WHERE id=$1 AND repository_id=$8 AND
        COALESCE(workflow_step_attempts.codex_completed_generation,workflow_generation)=$5)
      AND ($9='codex_collection_complete' OR NOT EXISTS (SELECT 1 FROM codex_delivery_receipts
        WHERE run_id=$1 AND node_id=$2 AND iteration=$3 AND attempt=$4 AND registered_at IS NOT NULL))`,
    [...this.codexDeliveryScope(authority,activation),repositoryId,state]);
  }

  async registeredCodexDelivery(authority: RunFileAuthority, activation: CodexActivation, repositoryId: number) {
    const receipt=await this.codexDeliveryReceipt(authority,activation,repositoryId);
    if(!receipt?.registered_at)return;
    await this.persistCodexDeliveryState(authority,activation,repositoryId,"codex_collection_complete");
    return {
      status:"registered" as const, digest:receipt.manifest_sha256, count:receipt.file_count,
      acknowledgement:receipt.runner_acknowledged_at ? "confirmed" as const : "pending" as const,
    };
  }

  async recordCodexDeliveryAcknowledgement(authority: RunFileAuthority, activation: CodexActivation, repositoryId: number, digest: string) {
    const result=await this.pool.query(`UPDATE codex_delivery_receipts SET runner_acknowledged_at=COALESCE(runner_acknowledged_at,now())
      WHERE run_id=$1 AND node_id=$2 AND iteration=$3 AND attempt=$4 AND generation=$5 AND activation_id=$6 AND job_id=$7
      AND repository_id=$8 AND manifest_sha256=$9 AND registered_at IS NOT NULL`,
    [...this.codexDeliveryScope(authority,activation),repositoryId,digest]);
    return result.rowCount===1;
  }

  async registerCodexDelivery(authority: RunFileAuthority, activation: CodexActivation, delivery: CodexDelivery, recoveryRepositoryId?: number) {
    const params=this.codexDeliveryScope(authority,activation);
    const { rows: [run] } = await this.pool.query<{ repository_id: string; initiator_id: string }>(`SELECT r.repository_id,r.initiator_id
      FROM workflow_runs r JOIN workflow_step_attempts s ON s.run_id=r.id
      WHERE s.run_id=$1 AND s.step_id=$2 AND s.iteration=$3 AND s.attempt=$4 AND s.graph_activation_id=$6 AND s.provider_task_id=$7
        AND r.initiator_id IS NOT NULL AND s.provider_state IN ('codex_collection_pending','codex_collection_recoverable','codex_collection_failed','codex_collection_complete')
        AND (($8::bigint IS NULL AND r.workflow_generation=$5 AND r.status IN ('running','waiting_approval') AND r.cancel_requested_at IS NULL
          AND s.status='waiting_provider') OR ($8::bigint=r.repository_id AND r.workflow_generation >= $5
          AND s.output_text IS NOT NULL AND COALESCE(s.codex_completed_generation,r.workflow_generation)=$5))`, [...params,recoveryRepositoryId??null]);
    if(!run)throw conflict();
    const scope={repositoryId:Number(run.repository_id),actorId:Number(run.initiator_id)};
    const registered=await this.registeredCodexDelivery(authority,activation,scope.repositoryId);
    if(registered)return registered;
    const recordLoss=async()=>{
      await this.persistCodexDeliveryState(authority,activation,scope.repositoryId,"codex_collection_lost");
      return await this.registeredCodexDelivery(authority,activation,scope.repositoryId)??{status:"lost" as const};
    };
    if(delivery.status==="collection_failed")return recordLoss();
    const manifest=delivery.digest;
    await this.pool.query(`INSERT INTO codex_delivery_receipts(run_id,node_id,iteration,attempt,generation,activation_id,job_id,
      repository_id,manifest_sha256,file_count) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [...params,scope.repositoryId,manifest,delivery.files.length]);
    const bound=await this.codexDeliveryReceipt(authority,activation,scope.repositoryId);
    if(!bound)throw conflict();
    if(!bound.registered_at){
      if(bound.manifest_sha256!==manifest)return recordLoss();
      try {
        for(const file of delivery.files)await this.registerCodexDeliverable(authority,activation,file,scope);
      } catch(error) {
        if(error instanceof FileFailure&&["file_checksum_mismatch","file_size_limit"].includes(error.code))return recordLoss();
        throw error;
      }
      await this.pool.query(`UPDATE codex_delivery_receipts SET registered_at=COALESCE(registered_at,now()) WHERE
        run_id=$1 AND node_id=$2 AND iteration=$3 AND attempt=$4 AND generation=$5 AND activation_id=$6 AND job_id=$7
        AND repository_id=$8 AND manifest_sha256=$9`,[...params,scope.repositoryId,manifest]);
    }
    const complete=await this.registeredCodexDelivery(authority,activation,scope.repositoryId);
    if(!complete)throw conflict();
    return complete;
  }

  private async registerCodexDeliverable(authority: RunFileAuthority, activation: CodexActivation, output: CodexDeliverable, scope: Scope) {
    const params = [authority.runId, authority.nodeId, activation.iteration, activation.attempt, output.filename];
    // The generated request ID is persisted before entering the usual Files
    // reservation/upload lifecycle, so retries converge on one immutable version.
    await this.pool.query(`INSERT INTO codex_deliverables(run_id,node_id,iteration,attempt,filename,repository_id,activation_id,job_id,
      size,sha256,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
    [...params, scope.repositoryId, activation.activationId, activation.jobId, output.size, output.sha256, randomUUID()]);
    const { rows: [entry] } = await this.pool.query<{ request_id: string; job_id: string; repository_id: string; activation_id: string; sha256: string; size: number; version_id: string | null }>(
      `SELECT request_id,job_id,repository_id,activation_id,sha256,size,version_id FROM codex_deliverables
        WHERE run_id=$1 AND node_id=$2 AND iteration=$3 AND attempt=$4 AND filename=$5`, params);
    if (!entry || entry.job_id !== activation.jobId || Number(entry.repository_id)!==scope.repositoryId || entry.activation_id!==activation.activationId || entry.sha256 !== output.sha256 || entry.size !== output.size) throw conflict();
    if (entry.version_id) return;
    const reserved = await this.reserve(scope, { requestId: entry.request_id, filename: output.filename, size: output.size,
      sha256: output.sha256, source: "library" });
    if (reserved.status === "uploading" || reserved.status === "uncertain")
      await this.recoverUpload(scope, reserved);
    let version = await this.version(scope, reserved);
    if(version.status==="failed"&&["storage_object_missing","storage_object_corrupt"].includes(version.failure??"")){
      // Recovery established that the previous object cannot be used. Reuse the
      // exact reservation and allocate a fresh object key for the retained bytes.
      await this.pool.query(`UPDATE file_versions SET status='pending',failure=NULL,object_key=$4,modified_at=now()
        WHERE repository_id=$1 AND id=$2 AND request_id=$3 AND status='failed'
          AND failure IN ('storage_object_missing','storage_object_corrupt')
          AND NOT EXISTS(SELECT 1 FROM file_execution_inputs WHERE version_id=$2)`,
      [scope.repositoryId,version.id,entry.request_id,this.attemptKey(scope,version.id)]);
      version=await this.version(scope,reserved);
    }
    if (version.status === "pending"){
      await this.upload(scope,reserved,output.sha256,Readable.from([Buffer.from(output.base64,"base64")]),
        AbortSignal.timeout(90_000),output.mediaType);
      version=await this.version(scope,reserved);
    }
    if (version.status !== "available" || version.sha256 !== output.sha256 || version.media_type !== output.mediaType) throw conflict();
    await this.pool.query(`UPDATE codex_deliverables SET file_id=$6,version_id=$7
      WHERE run_id=$1 AND node_id=$2 AND iteration=$3 AND attempt=$4 AND filename=$5 AND file_id IS NULL`,
    [...params, reserved.id, reserved.versionId]);
  }

  private async change(scope: Scope, input:
    Extract<FileCommand, { action: "metadata" | "archive" | "restore" | "delete" }>) {
    const deleting = input.action === "delete";
    if (deleting) void this.storage;
    await inTransaction(this.pool, async db => {
      const file = await this.file(scope, input.id, db, true);
      this.requireOwner(scope, file);
      if (file.revision !== input.revision) throw conflict();
      if (input.action === "metadata") {
        const { name, description, category, tags } = input.metadata;
        await db.query(`UPDATE files SET name=$2,description=$3,category=$4,tags=$5,revision=revision+1,modified_at=now()
          WHERE id=$1`, [input.id, name, description, category, tags]);
        return;
      }
      if ((await db.query("SELECT 1 FROM file_versions WHERE file_id=$1 AND status IN ('pending','uploading','uncertain') LIMIT 1", [file.id])).rowCount)
        throw conflict();
      if (input.action === "archive" && file.status !== "available" || input.action === "restore" && file.status !== "archived") throw conflict();
      if (deleting && file.status !== "archived" && file.status !== "failed") throw conflict();
      if (deleting && (await db.query("SELECT 1 FROM file_execution_inputs WHERE file_id=$1 LIMIT 1", [file.id])).rowCount)
        throw new FileFailure("file_referenced");
      const state = deleting ? "deleting" : input.action === "archive" ? "archived" : "available";
      await db.query("UPDATE files SET status=$2,revision=revision+1,modified_at=now() WHERE id=$1", [input.id, state]);
    });
    if (deleting) {
      return { completed: await this.finishDeletion(scope.repositoryId, input.id, AbortSignal.timeout(20_000)) };
    }
    return this.detail(scope, input.id);
  }

  private async finishDeletion(repositoryId: number, id: string, signal: AbortSignal) {
    const token = randomUUID();
    const claimed = await this.pool.query(`UPDATE files SET deletion_token=$3,deletion_expires_at=clock_timestamp()+interval '2 minutes'
      WHERE repository_id=$1 AND id=$2 AND status='deleting' AND
        (deletion_expires_at IS NULL OR deletion_expires_at<=clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM file_execution_inputs WHERE file_id=$2)`, [repositoryId, id, token]);
    if (!claimed.rowCount) return false;
    try {
      const pending = (await this.pool.query<VersionRow>(`SELECT id,object_key,status FROM file_versions WHERE repository_id=$1
        AND file_id=$2 AND status IN ('available','failed') ORDER BY version LIMIT 20`, [repositoryId, id])).rows;
      for (const version of pending) {
        if (signal.aborted || !(await this.pool.query(`SELECT 1 FROM files WHERE id=$1 AND deletion_token=$2
          AND deletion_expires_at>clock_timestamp()`, [id, token])).rowCount) return false;
        if (version.status === "available") await this.storage.remove(version.object_key, signal);
        await inTransaction(this.pool, async db => {
          const removed = await db.query(`UPDATE file_versions SET status='deleted',extracted_text=NULL WHERE id=$1 AND file_id=$2
            AND EXISTS (SELECT 1 FROM files WHERE id=$2 AND deletion_token=$3 AND deletion_expires_at>clock_timestamp())`,
          [version.id, id, token]);
          if (removed.rowCount && version.status === "failed") await this.retire(db, repositoryId, version.object_key);
        });
      }
      const changed = await this.pool.query(`UPDATE files SET status='deleted',current_version_id=NULL,modified_at=now()
        WHERE repository_id=$1 AND id=$2 AND status='deleting' AND deletion_token=$3 AND deletion_expires_at>clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM file_versions WHERE file_id=$2 AND status<>'deleted')`, [repositoryId, id, token]);
      return Boolean(changed.rowCount);
    } catch (error) { throw storageFailure(error); }
    finally {
      await this.pool.query(`UPDATE files SET deletion_token=NULL,deletion_expires_at=NULL WHERE id=$1 AND deletion_token=$2`,
        [id, token]);
    }
  }

  async readiness(scope: Scope) {
    const metrics = (await this.pool.query<{
      files: number; bytes: string; pending: number; failed: number; unconfirmed: number; extractionFailures: number; integrityFailures: number; cleanupPending: number; cleanupFailures: number;
    }>(`SELECT
      (SELECT count(*)::int FROM files WHERE repository_id=$1 AND status NOT IN ('deleting','deleted')) AS files,
      COALESCE(sum(size) FILTER (WHERE status='available'),0)::text AS bytes,
      count(*) FILTER (WHERE status IN ('pending','uploading'))::int AS pending,
      count(*) FILTER (WHERE status='failed')::int AS failed,
      (SELECT count(*)::int FROM file_retired_objects WHERE repository_id=$1) AS "cleanupPending",
      (SELECT count(*)::int FROM file_retired_objects WHERE repository_id=$1 AND failure IS NOT NULL) AS "cleanupFailures",
      count(*) FILTER (WHERE status='available' AND failure IS NOT NULL)::int AS "integrityFailures",
      (count(*) FILTER (WHERE status='uncertain')+(SELECT count(*) FROM files WHERE repository_id=$1 AND status='deleting')+
        (SELECT count(*) FROM file_storage_probes WHERE repository_id=$1))::int AS unconfirmed,
      count(*) FILTER (WHERE extraction='failed' AND status='available')::int AS "extractionFailures"
      FROM file_versions WHERE repository_id=$1`, [scope.repositoryId])).rows[0];
    const settings = this.configuration.settings;
    let state: string = "bucket_accessible";
    try { await this.storage.readiness(); }
    catch (error) { state = storageFailure(error).code; }
    return { state, metrics, settings: settings && { endpoint: settings.endpoint, bucket: settings.bucket, region: settings.region,
      pathStyle: settings.pathStyle, maxFileBytes: settings.maxFileBytes } };
  }

  async validate(scope: Scope) {
    const storage = this.storage;
    return this.transfer(async () => {
      const body = Buffer.from(randomUUID());
      const sha256 = createHash("sha256").update(body).digest("hex");
      const key = `diagnostics/${scope.repositoryId}/${randomUUID()}`;
      await this.pool.query("INSERT INTO file_storage_probes(object_key,repository_id) VALUES($1,$2)", [key, scope.repositoryId]);
      let stage = "write";
      try {
        await temporary(async path => {
          await writeFile(path, body, { mode: 0o600 });
          await storage.put(key, path, body.length, sha256);
          stage = "inspect";
          const info = await storage.info(key);
          if (info.size !== body.length || info.sha256 !== sha256) throw new FileFailure("storage_object_corrupt");
          stage = "read";
          const object = await storage.get(key);
          const bytes: Buffer[] = [];
          let length = 0;
          for await (const part of object.body) {
            length += part.length;
            if (length > body.length) throw new FileFailure("storage_object_corrupt");
            bytes.push(part);
          }
          if (length !== body.length || !bytesMatch(Buffer.concat(bytes), sha256)) throw new FileFailure("storage_object_corrupt");
        });
        stage = "delete";
        await storage.remove(key);
        await this.pool.query("DELETE FROM file_storage_probes WHERE object_key=$1", [key]);
        return { state: "operational" };
      } catch (error) {
        return { state: storageFailure(error).code, stage };
      }
    });
  }

  private async claimRecovery(scope: Scope, selection: FileSelection, manual: boolean) {
    return inTransaction(this.pool, async db => {
      const file = await this.file(scope, selection.id, db, true).catch(error => {
        if (!manual && error instanceof FileFailure && error.code === "file_not_found") return undefined;
        throw error;
      });
      if (!file) return undefined;
      if (manual) this.requireOwner(scope, file);
      const claimed = await db.query<VersionRow>(`UPDATE file_versions SET status='uncertain',operation_token=$4,
        operation_expires_at=clock_timestamp()+interval '2 minutes',modified_at=now()
        WHERE id=$1 AND file_id=$2 AND repository_id=$3 AND
          (status IN ('uploading','uncertain') AND COALESCE(operation_expires_at,modified_at+interval '5 minutes')<=clock_timestamp()
            OR status='pending' AND modified_at<=clock_timestamp()-interval '1 day')
        AND NOT EXISTS (SELECT 1 FROM file_execution_inputs WHERE version_id=$1)
        RETURNING *`, [selection.versionId, selection.id, scope.repositoryId, randomUUID()]);
      return claimed.rows[0];
    });
  }

  private async inspectUpload(scope: Scope, version: VersionRow, signal: AbortSignal) {
    try {
      await temporary(async path => {
        await this.verified(version, path, signal);
        const extraction = await extract(path, version.filename, version.size);
        signal.throwIfAborted();
        await this.available(scope, version, extraction);
      });
      return "recovered" as const;
    } catch (error) {
      const code = storageFailure(error).code;
      const definitive = code === "storage_object_missing" || code === "storage_object_corrupt";
      if (!await this.settleFailure(scope, version, code, definitive ? undefined : 30)) return "deferred" as const;
      return definitive ? "failed" as const : "deferred" as const;
    }
  }

  private async recoverUpload(scope: Scope, selection: FileSelection) {
    void this.storage;
    return this.transfer(async () => {
      const version = await this.claimRecovery(scope, selection, true);
      if (!version) throw conflict();
      const result = await this.inspectUpload(scope, version, AbortSignal.timeout(60_000));
      return { result };
    });
  }

  private async discardUpload(scope: Scope, selection: FileSelection) {
    await inTransaction(this.pool, async db => {
      const file = await this.file(scope, selection.id, db, true);
      this.requireOwner(scope, file);
      const discarded = await db.query<{object_key: string}>(`UPDATE file_versions SET status='deleted',
        operation_token=NULL,operation_expires_at=NULL,modified_at=now()
        WHERE id=$1 AND file_id=$2 AND repository_id=$3 AND id IS DISTINCT FROM $4 AND
          (status IN ('pending','failed') OR status IN ('uploading','uncertain') AND
            COALESCE(operation_expires_at,modified_at+interval '5 minutes')<=clock_timestamp())
          AND NOT EXISTS (SELECT 1 FROM file_execution_inputs WHERE version_id=$1)
        RETURNING object_key`, [selection.versionId, selection.id, scope.repositoryId, file.current_version_id]);
      if (!discarded.rows[0]) throw conflict();
      await this.retire(db, scope.repositoryId, discarded.rows[0].object_key);
      if (!file.current_version_id) await db.query(`UPDATE files SET status='deleted',revision=revision+1,modified_at=now()
        WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM file_versions WHERE file_id=$1 AND status IN ('pending','uploading','uncertain','available'))`, [file.id]);
    });
    return { discarded: true };
  }

  private async cleanRetired(scope: Scope, deadline: AbortSignal) {
    let cleaned = 0, cleanupFailed = 0;
    for (let count = 0; count < 3 && !deadline.aborted; count++) {
      const token = randomUUID();
      const claimed = await this.pool.query<{object_key: string}>(`WITH candidate AS (
          SELECT object_key FROM file_retired_objects WHERE repository_id=$1 AND eligible_at<=clock_timestamp()
            AND (operation_expires_at IS NULL OR operation_expires_at<=clock_timestamp())
            AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.object_key=file_retired_objects.object_key
              AND (v.status IN ('pending','uploading','uncertain','available') OR
                EXISTS (SELECT 1 FROM file_execution_inputs i WHERE i.version_id=v.id)))
          ORDER BY eligible_at FOR UPDATE SKIP LOCKED LIMIT 1
        )
        UPDATE file_retired_objects r SET operation_token=$2,operation_expires_at=clock_timestamp()+interval '2 minutes'
        FROM candidate WHERE r.object_key=candidate.object_key RETURNING r.object_key`, [scope.repositoryId, token]);
      const key = claimed.rows[0]?.object_key;
      if (!key) break;
      try {
        await this.storage.abortAbandoned(key, deadline);
        await this.storage.remove(key, deadline);
        cleaned += (await this.pool.query(`DELETE FROM file_retired_objects
          WHERE object_key=$1 AND operation_token=$2 AND operation_expires_at>clock_timestamp()`, [key, token])).rowCount ?? 0;
      } catch (error) {
        cleanupFailed += (await this.pool.query(`UPDATE file_retired_objects SET operation_token=NULL,operation_expires_at=NULL,
          eligible_at=clock_timestamp()+interval '30 seconds',failure=$3
          WHERE object_key=$1 AND operation_token=$2 AND operation_expires_at>clock_timestamp()`,
        [key, token, storageFailure(error).code])).rowCount ?? 0;
      }
    }
    return { cleaned, cleanupFailed };
  }

  async reconcile(scope: Scope) {
    void this.storage;
    return this.transfer(async () => {
      const expired = await this.pool.query<{file_id: string; id: string}>(`SELECT file_id,id FROM file_versions WHERE repository_id=$1 AND
        (status IN ('uploading','uncertain') AND COALESCE(operation_expires_at,modified_at+interval '5 minutes')<=clock_timestamp()
          OR status='pending' AND modified_at<=clock_timestamp()-interval '1 day')
        ORDER BY modified_at LIMIT 3`, [scope.repositoryId]);
      const deadline = AbortSignal.timeout(60_000);
      const totals = { recovered: 0, failed: 0, deferred: 0, deleted: 0 };
      for (const row of expired.rows) {
        if (deadline.aborted) break;
        const version = await this.claimRecovery(scope, { id: row.file_id, versionId: row.id }, false);
        if (version) totals[await this.inspectUpload(scope, version, deadline)]++;
      }
      await this.pool.query(`WITH expired AS (
        SELECT object_key FROM file_storage_probes WHERE repository_id=$1 AND recover_after<=clock_timestamp()
        ORDER BY recover_after LIMIT 3 FOR UPDATE SKIP LOCKED
      ), probes AS (
        DELETE FROM file_storage_probes p USING expired WHERE p.object_key=expired.object_key RETURNING p.object_key,p.repository_id
      ) INSERT INTO file_retired_objects(object_key,repository_id) SELECT object_key,repository_id FROM probes ON CONFLICT DO NOTHING`,
      [scope.repositoryId]);
      const cleanup = await this.cleanRetired(scope, deadline);
      const deleting = await this.pool.query<{ id: string }>("SELECT id FROM files WHERE repository_id=$1 AND status='deleting' AND (deletion_expires_at IS NULL OR deletion_expires_at<=clock_timestamp()) ORDER BY modified_at LIMIT 1", [scope.repositoryId]);
      if (!deadline.aborted && deleting.rows[0]) totals.deleted = Number(await this.finishDeletion(scope.repositoryId, deleting.rows[0].id, deadline));
      return { ...totals, ...cleanup };
    });
  }
}
