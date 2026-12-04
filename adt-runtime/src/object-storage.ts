import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListMultipartUploadsCommand, PutObjectCommand, S3Client,
  UploadPartCommand } from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { fileFailureCodes, MAX_FILE_BYTES, type FileFailureCode } from "./file-contract.ts";
import { optionalSecretValue, secretValue } from "./deployment-secrets.js";

export class FileFailure extends Error {
  constructor(readonly code: FileFailureCode) { super(fileFailureCodes[code][1]); }
}
const prefix = "ADT_RUNTIME_S3_";
const partBytes = 5 * 1024 * 1024;

export type S3Settings = {
  endpoint: string; region: string; bucket: string; pathStyle: boolean;
  maxFileBytes: number; connectionTimeoutMs: number; operationTimeoutMs: number;
};
export type StorageConfiguration = {
  settings?: S3Settings;
  adapter?: ObjectStorage;
  failure?: "storage_not_configured" | "storage_configuration_invalid";
};

export function configureObjectStorage(env: Record<string, string | undefined> = process.env): StorageConfiguration {
  const identity = ["ENDPOINT", "REGION", "BUCKET", "ACCESS_KEY_ID", "ACCESS_KEY_ID_FILE",
    "SECRET_ACCESS_KEY", "SECRET_ACCESS_KEY_FILE", "SESSION_TOKEN", "SESSION_TOKEN_FILE"];
  if (!identity.some(name => env[prefix + name] !== undefined)) return { failure: "storage_not_configured" };
  const get = (name: string) => env[prefix + name]?.trim();
  const integer = (name: string, fallback: number, min: number, max: number) => {
    const n = Number(get(name) ?? fallback);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw Error();
    return n;
  };
  try {
    const endpoint = new URL(get("ENDPOINT") ?? "");
    const region = get("REGION"), bucket = get("BUCKET"), pathStyle = get("PATH_STYLE") ?? "true";
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== "/" || endpoint.href.length > 512 ||
      !region || !/^[a-z0-9-]{1,64}$/.test(region) || !bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
      !["false", "true"].includes(pathStyle)) throw Error();
    const settings = { endpoint: endpoint.origin, region, bucket, pathStyle: pathStyle === "true",
      maxFileBytes: integer("MAX_UPLOAD_BYTES", MAX_FILE_BYTES, 1, MAX_FILE_BYTES),
      connectionTimeoutMs: integer("CONNECTION_TIMEOUT_MS", 3000, 100, 15000),
      operationTimeoutMs: integer("OPERATION_TIMEOUT_MS", 30000, 1000, 60000) };
    const sessionToken = optionalSecretValue(prefix + "SESSION_TOKEN", env);
    const credentials = {
      accessKeyId: secretValue(prefix + "ACCESS_KEY_ID", env),
      secretAccessKey: secretValue(prefix + "SECRET_ACCESS_KEY", env),
      ...(sessionToken === undefined ? {} : { sessionToken }),
    };
    return { settings, adapter: new ObjectStorage(settings, credentials) };
  } catch { return { failure: "storage_configuration_invalid" }; }
}

export function storageFailure(error: unknown, fallback: FileFailureCode = "storage_operation_unconfirmed"): FileFailure {
  if (error instanceof FileFailure) return error;
  const value = error as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } } | undefined;
  const status = value?.$metadata?.httpStatusCode;
  if (status === 401 || status === 403 || ["InvalidAccessKeyId", "SignatureDoesNotMatch", "AccessDenied", "ExpiredToken"].includes(value?.name ?? ""))
    return new FileFailure("storage_permission_denied");
  if (value?.name === "NoSuchBucket") return new FileFailure("storage_bucket_missing");
  if (status === 404) return new FileFailure("storage_object_missing");
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "ECONNRESET"].includes(value?.code ?? "") ||
    ["TimeoutError", "AbortError"].includes(value?.name ?? ""))
    return new FileFailure("storage_unreachable");
  return new FileFailure(fallback);
}

export class ObjectStorage {
  private readonly client: S3Client;
  constructor(readonly settings: S3Settings, credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }) {
    this.client = new S3Client({
      endpoint: settings.endpoint, region: settings.region, forcePathStyle: settings.pathStyle, credentials, maxAttempts: 1,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      requestHandler: new NodeHttpHandler({ connectionTimeout: settings.connectionTimeoutMs, socketTimeout: settings.operationTimeoutMs }),
    });
  }
  private signal(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(this.settings.operationTimeoutMs);
    return signal ? AbortSignal.any([timeout, signal]) : timeout;
  }
  private target(key: string) { return { Bucket: this.settings.bucket, Key: key }; }

  async readiness() {
    try { await this.client.send(new HeadBucketCommand({ Bucket: this.settings.bucket }), { abortSignal: this.signal() }); }
    catch (error) { throw storageFailure(error, "storage_unreachable").code === "storage_object_missing"
      ? new FileFailure("storage_bucket_missing") : storageFailure(error, "storage_unreachable"); }
  }
  async info(key: string, signal?: AbortSignal) {
    const result = await this.client.send(new HeadObjectCommand(this.target(key)), { abortSignal: this.signal(signal) });
    return { size: result.ContentLength, sha256: result.Metadata?.sha256 };
  }
  async get(key: string, signal?: AbortSignal) {
    const abortSignal = this.signal(signal);
    const result = await this.client.send(new GetObjectCommand(this.target(key)), { abortSignal });
    if (!(result.Body instanceof Readable)) throw new FileFailure("storage_operation_unconfirmed");
    const body = result.Body;
    const abort = () => body.destroy(new FileFailure("storage_unreachable"));
    abortSignal.addEventListener("abort", abort, { once: true });
    body.once("close", () => abortSignal.removeEventListener("abort", abort));
    if (abortSignal.aborted) abort();
    return { body, size: result.ContentLength, sha256: result.Metadata?.sha256 };
  }
  async put(key: string, path: string, size: number, sha256: string, signal?: AbortSignal) {
    const target = { ...this.target(key), Metadata: { sha256 }, ContentType: "application/octet-stream" };
    const abortSignal = this.signal(signal);
    if (size <= partBytes) {
      const body = createReadStream(path);
      try {
        await this.client.send(new PutObjectCommand({ ...target, Body: body, ContentLength: size, IfNoneMatch: "*" }), { abortSignal });
      } finally { body.destroy(); }
      return;
    }
    const handle = await open(path, "r");
    let uploadId: string | undefined;
    try {
      ({ UploadId: uploadId } = await this.client.send(new CreateMultipartUploadCommand(target), { abortSignal }));
      if (!uploadId) throw new FileFailure("storage_operation_unconfirmed");
      const parts: { ETag: string; PartNumber: number }[] = [];
      for (let position = 0; position < size; position += partBytes) {
        const length = Math.min(partBytes, size - position);
        const data = Buffer.alloc(length);
        const { bytesRead } = await handle.read({ buffer: data, position, length });
        if (bytesRead !== length) throw new FileFailure("file_checksum_mismatch");
        const part = { UploadId: uploadId, PartNumber: parts.length + 1 };
        const { ETag } = await this.client.send(new UploadPartCommand({ ...this.target(key), ...part, Body: data, ContentLength: length }), { abortSignal });
        if (!ETag) throw new FileFailure("storage_operation_unconfirmed");
        parts.push({ ETag, PartNumber: part.PartNumber });
      }
      await this.client.send(new CompleteMultipartUploadCommand({ ...this.target(key), UploadId: uploadId,
        MultipartUpload: { Parts: parts }, IfNoneMatch: "*" }), { abortSignal });
      uploadId = undefined;
    } finally {
      await handle.close();
      if (uploadId) await this.abort(key, uploadId).catch(() => undefined);
    }
  }
  async remove(key: string, signal?: AbortSignal) {
    await this.client.send(new DeleteObjectCommand(this.target(key)), { abortSignal: this.signal(signal) });
  }
  async abort(key: string, uploadId: string) {
    await this.client.send(new AbortMultipartUploadCommand({ ...this.target(key), UploadId: uploadId }), { abortSignal: this.signal() });
  }
  async abortAbandoned(key: string, signal?: AbortSignal) {
    const abortSignal = this.signal(signal);
    let keyMarker: string | undefined, uploadIdMarker: string | undefined;
    for (let page = 0; page < 4; page++) {
      const uploads = await this.client.send(new ListMultipartUploadsCommand({ Bucket: this.settings.bucket, Prefix: key, MaxUploads: 50,
        KeyMarker: keyMarker, UploadIdMarker: uploadIdMarker }), { abortSignal });
      for (const entry of uploads.Uploads ?? []) {
        // S3 sorts keys and Prefix may also match newer attempts of a legacy version.
        if (entry.Key !== key) continue;
        if (!entry.UploadId) throw new FileFailure("storage_operation_unconfirmed");
        try {
          await this.client.send(new AbortMultipartUploadCommand({ ...this.target(key), UploadId: entry.UploadId }), { abortSignal });
        } catch (error) {
          if ((error as { name?: string })?.name !== "NoSuchUpload") throw error;
        }
      }
      if (!uploads.IsTruncated || uploads.Uploads?.some(entry => entry.Key && entry.Key !== key)) return;
      if (!uploads.NextKeyMarker || uploads.NextKeyMarker === keyMarker && uploads.NextUploadIdMarker === uploadIdMarker) break;
      keyMarker = uploads.NextKeyMarker;
      uploadIdMarker = uploads.NextUploadIdMarker;
    }
    throw new FileFailure("storage_operation_unconfirmed");
  }
}

export function bytesMatch(data: Uint8Array, sha256: string) {
  return createHash("sha256").update(data).digest("hex") === sha256;
}
