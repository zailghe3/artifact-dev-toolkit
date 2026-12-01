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
  creator_id: string; source: FileVersion["source"]; failure: FileFailureCode | null; object_key: string };
type Extraction = Awaited<ReturnType<typeof extractFile>>;
type Query = Pick<Pool, "query">;

const versionView = (v: VersionRow): FileVersion => ({
  id: v.id, fileId: v.file_id, version: v.version, filename: v.filename, extension: v.extension,
  hasText: v.has_text ?? Boolean(v.extracted_text), size: v.size, sha256: v.sha256,
  mediaType: v.media_type, status: v.status, extraction: v.extraction,
  image: ["image/jpeg", "image/png", "image/webp"].includes(v.media_type), createdAt: new Date(v.created_at).toISOString(),
  creatorId: Number(v.creator_id), source: v.source, failure: v.failure,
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
        const row = (await this.pool.query<{ extracted_text: string | null }>(`SELECT extracted_text FROM file_versions
          WHERE repository_id=$1 AND file_id=$2 AND id=$3 AND status='available'`,
        [scope.repositoryId, command.selection.id, command.selection.versionId])).rows[0];
        if (!row?.extracted_text) throw missing();
        return { text: row.extracted_text };
      }
      case "reserve": return this.reserve(scope, command.upload);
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
    const result = await this.pool.query<FileRow & { current: VersionRow | null }>(`SELECT f.*, CASE WHEN v.id IS NOT NULL THEN (row_to_json(v)::jsonb - 'extracted_text' - 'object_key') ||
      jsonb_build_object('has_text',v.extracted_text IS NOT NULL) END AS current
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
        creator_id,source,failure,extracted_text IS NOT NULL AS has_text FROM file_versions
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
        if (prior.status === "failed" && ["pending", "available", "failed"].includes(file.status) &&
          !(await db.query("SELECT 1 FROM file_versions WHERE file_id=$1 AND version>$2 LIMIT 1", [file.id, prior.version])).rowCount) {
          await db.query(`UPDATE file_versions SET status='pending',failure=NULL,operation_expires_at=NULL,modified_at=now()
            WHERE id=$1 AND status='failed'`, [prior.id]);
          await db.query("UPDATE files SET status='pending',revision=revision+1,modified_at=now() WHERE id=$1 AND status='failed'", [file.id]);
          return { id: prior.file_id, versionId: prior.id, status: "pending" };
        }
        return { id: prior.file_id, versionId: prior.id, status: prior.status };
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
        extname(input.filename).slice(1, 33).toLowerCase(), input.size, input.sha256, `files/${scope.repositoryId}/${versionId}`, input.source]);
      return { id, versionId, status: "pending" };
    });
  }

  private async claim(scope: Scope, selection: FileSelection, checksum: string) {
    return inTransaction(this.pool, async db => {
      const file = await this.file(scope, selection.id, db, true);
      this.requireOwner(scope, file);
      const version = await this.version(scope, selection, db, true);
      if (Number(version.creator_id) !== scope.actorId || version.sha256 !== checksum) throw new FileFailure("file_checksum_mismatch");
      if (version.size > this.limit) throw new FileFailure("file_size_limit");
      if (version.status === "available") return version;
      if (version.status !== "pending" || file.status === "archived") throw conflict();
      await db.query(`UPDATE file_versions SET status='uploading',operation_expires_at=now()+interval '5 minutes',modified_at=now() WHERE id=$1`, [version.id]);
      return version;
    });
  }

  private async available(scope: Scope, version: VersionRow, result: Extraction) {
    await inTransaction(this.pool, async db => {
      const file = await this.file(scope, version.file_id, db, true);
      const updated = await db.query(`UPDATE file_versions SET status='available',media_type=$2,extraction=$3,
        extracted_text=$4,extraction_revision=$5,failure=NULL,operation_expires_at=NULL,modified_at=now()
        WHERE id=$1 AND status IN ('uploading','uncertain')`, [version.id, result.mediaType, result.extraction, result.text ?? null, FILE_EXTRACTION_REVISION]);
      if (!updated.rowCount || file.status === "archived") throw conflict();
      await db.query("UPDATE files SET status='available',current_version_id=$2,revision=revision+1,modified_at=now() WHERE id=$1",
        [file.id, version.id]);
    });
  }

  private async failed(scope: Scope, version: VersionRow, code: FileFailureCode, uncertain: boolean, expected?: VersionRow["status"]) {
    await inTransaction(this.pool, async db => {
      await this.file(scope, version.file_id, db, true);
      const result = await db.query(`UPDATE file_versions SET status=$2,failure=$3,modified_at=now()
        WHERE id=$1 AND status IN ('uploading','uncertain','pending') AND ($4::text IS NULL OR status=$4)`,
      [version.id, uncertain ? "uncertain" : "failed", code, expected ?? null]);
      if (result.rowCount && !uncertain)
        await db.query("UPDATE files SET status='failed',revision=revision+1,modified_at=now() WHERE id=$1 AND status='pending'", [version.file_id]);
    });
  }

  async upload(scope: Scope, selection: FileSelection, checksum: string, source: Readable, signal: AbortSignal) {
    const storage = this.storage;
    return this.transfer(async () => {
      const version = await this.claim(scope, selection, checksum);
      if (version.status === "available") return versionView(version);
      let enteredStorage = false;
      try {
        await temporary(async path => {
          await spool(source, path, version.size, checksum, signal, "file_checksum_mismatch");
          enteredStorage = true;
          await storage.put(version.object_key, path, version.size, checksum, signal);
          const observed = await storage.info(version.object_key, signal);
          if (observed.size !== version.size || observed.sha256 !== checksum) throw new FileFailure("storage_object_corrupt");
          await this.verified(version, undefined, signal);
          const extraction = await extract(path, version.filename, version.size);
          await this.available(scope, version, extraction);
        });
        return versionView(await this.version(scope, selection));
      } catch (error) {
        const failure = enteredStorage ? storageFailure(error) :
          error instanceof FileFailure ? error : new FileFailure("file_checksum_mismatch");
        await this.failed(scope, version, failure.code, enteredStorage).catch(() => undefined);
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
    const versions = await this.pool.query<VersionRow>(`SELECT v.* FROM file_execution_inputs i
      JOIN file_execution_agents a ON a.run_id=i.run_id
      JOIN workflow_runs r ON r.id=i.run_id AND r.repository_id=i.repository_id
      JOIN file_versions v ON v.repository_id=i.repository_id AND v.file_id=i.file_id AND v.id=i.version_id
      WHERE i.run_id=$1 AND a.node_id=$2 AND r.workflow_generation=$3 AND r.status='running'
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
    try {
      const pending = (await this.pool.query<VersionRow>(`SELECT id,object_key FROM file_versions WHERE repository_id=$1
        AND file_id=$2 AND status<>'deleted' ORDER BY version LIMIT 20`, [repositoryId, id])).rows;
      for (const version of pending) {
        if (signal.aborted) return false;
        await this.storage.remove(version.object_key, signal);
        await this.pool.query("UPDATE file_versions SET status='deleted',extracted_text=NULL WHERE id=$1 AND file_id=$2", [version.id, id]);
      }
      const changed = await this.pool.query(`UPDATE files SET status='deleted',current_version_id=NULL,modified_at=now()
        WHERE repository_id=$1 AND id=$2 AND status='deleting'
        AND NOT EXISTS (SELECT 1 FROM file_versions WHERE file_id=$2 AND status<>'deleted')`, [repositoryId, id]);
      return Boolean(changed.rowCount);
    } catch (error) { throw storageFailure(error); }
  }

  async readiness(scope: Scope) {
    const metrics = (await this.pool.query<{
      files: number; bytes: string; pending: number; failed: number; unconfirmed: number; extractionFailures: number; integrityFailures: number;
    }>(`SELECT
      (SELECT count(*)::int FROM files WHERE repository_id=$1 AND status NOT IN ('deleting','deleted')) AS files,
      COALESCE(sum(size) FILTER (WHERE status='available'),0)::text AS bytes,
      count(*) FILTER (WHERE status IN ('pending','uploading'))::int AS pending,
      count(*) FILTER (WHERE status='failed')::int AS failed,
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

  async reconcile(scope: Scope) {
    const storage = this.storage;
    return this.transfer(async () => {
      const expired = await this.pool.query<VersionRow>(`SELECT * FROM file_versions WHERE repository_id=$1 AND
        (status IN ('uploading','uncertain') AND operation_expires_at < now() OR status='pending' AND modified_at < now()-interval '1 day')
        ORDER BY modified_at LIMIT 3`, [scope.repositoryId]);
      const deadline = AbortSignal.timeout(18_000);
      let recovered = 0, failed = 0;
      for (const version of expired.rows) {
        if (deadline.aborted) break;
        if (version.status === "pending") {
          await this.failed(scope, version, "storage_operation_unconfirmed", false, "pending");
          failed++;
          continue;
        }
        try {
          await storage.abortAbandoned(version.object_key, deadline);
          await temporary(async path => {
            await this.verified(version, path, deadline);
            await this.available(scope, version, await extract(path, version.filename, version.size));
          });
          recovered++;
        } catch (error) {
          if (storageFailure(error).code === "storage_object_missing") {
            await this.failed(scope, version, "storage_object_missing", false);
            failed++;
          }
        }
      }
      const deleting = await this.pool.query<{ id: string }>("SELECT id FROM files WHERE repository_id=$1 AND status='deleting' ORDER BY modified_at LIMIT 1", [scope.repositoryId]);
      let deleted = 0;
      if (!deadline.aborted && deleting.rows[0]) deleted = Number(await this.finishDeletion(scope.repositoryId, deleting.rows[0].id, deadline));
      const probes = await this.pool.query<{ object_key: string }>(`SELECT object_key FROM file_storage_probes
        WHERE repository_id=$1 AND recover_after<now() ORDER BY recover_after LIMIT 3`, [scope.repositoryId]);
      for (const probe of probes.rows) {
        if (deadline.aborted) break;
        await storage.remove(probe.object_key, deadline);
        await this.pool.query("DELETE FROM file_storage_probes WHERE object_key=$1", [probe.object_key]);
      }
      return { recovered, failed, deleted };
    });
  }
}
