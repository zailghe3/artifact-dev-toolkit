import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FILE_CONTROL_BYTES, FILE_CONTROL_PATH, FILE_TRANSFER_PATH, fileFailureCodes, fileId, fileWire, type FileFailureCode } from "./file-contract.ts";
import type { FileService } from "./file-service.js";
import { FileFailure } from "./object-storage.js";
import { authenticate, authenticateDigest, PROTOCOL_VERSION, type ReplayCache } from "./protocol.js";

const transferRoute = new RegExp(`^${FILE_TRANSFER_PATH}/([1-9][0-9]{0,15})/([1-9][0-9]{0,15})/([a-f0-9-]{36})/([a-f0-9-]{36})/(upload|download|preview)$`);
const cacheHeaders = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
export function isFileRoute(path: string) { return path === FILE_CONTROL_PATH || path.startsWith(FILE_TRANSFER_PATH + "/"); }
function json(res: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  res.writeHead(status, { ...cacheHeaders, "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
function disposition(filename: string, inline: boolean) {
  return `${inline ? "inline" : "attachment"}; filename="file"; filename*=UTF-8''${encodeURIComponent(filename)
    .replace(/['()*]/g, value => `%${value.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export async function handleFileRequest(req: IncomingMessage, res: ServerResponse, path: string, options: {
  service?: FileService; secret: string; replays: ReplayCache; now?: () => number;
  canOperate?: (repositoryId: number, actorId: number) => Promise<boolean>;
  recordNonce?: (nonce: string, timestamp: number) => Promise<boolean>;
}) {
  const { service, secret, replays, now, recordNonce } = options;
  const reject = (code: FileFailureCode) => { json(res, fileFailureCodes[code][0], { code }); };
  const method = req.method ?? "";
  try {
    if (req.headers["x-adt-protocol"] !== PROTOCOL_VERSION) return reject("unauthorized");
    if (!service || !recordNonce) return reject("storage_not_configured");
    const claimNonce = async () => {
      if (!await recordNonce(String(req.headers["x-adt-nonce"]), Number(req.headers["x-adt-timestamp"])))
        throw new FileFailure("unauthorized");
    };
    if (path === FILE_CONTROL_PATH) {
      if (method !== "POST") return reject("invalid_request");
      const data: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > FILE_CONTROL_BYTES) return reject("invalid_request");
        data.push(chunk);
      }
      const body = Buffer.concat(data);
      if (!authenticate(req.headers, method, path, body, secret, replays, now?.())) return reject("unauthorized");
      await claimNonce();
      let value: unknown;
      try { value = JSON.parse(body.toString("utf8")); } catch { return reject("invalid_request"); }
      const parsed = fileWire.safeParse(value);
      if (!parsed.success) return reject("invalid_request");
      const { repositoryId, actorId, command } = parsed.data;
      if ((command.action === "validate" || command.action === "reconcile") &&
        !await options.canOperate?.(repositoryId, actorId)) return reject("forbidden");
      return json(res, 200, await service.command(parsed.data, command));
    }
    const match = transferRoute.exec(path);
    if (!match) return reject("invalid_request");
    const [, repository, actor, id, versionId, kind] = match;
    const scope = { repositoryId: Number(repository), actorId: Number(actor) };
    if (!Number.isSafeInteger(scope.repositoryId) || !Number.isSafeInteger(scope.actorId) ||
      !fileId.safeParse(id).success || !fileId.safeParse(versionId).success ||
      method !== (kind === "upload" ? "PUT" : "GET")) return reject("invalid_request");
    const digest = req.headers["x-adt-content-sha256"];
    const authorized = kind === "upload" ? typeof digest === "string" &&
      authenticateDigest(req.headers, method, path, digest, secret, replays, now?.()) :
      authenticate(req.headers, method, path, Buffer.alloc(0), secret, replays, now?.());
    if (!authorized) return reject("unauthorized");
    await claimNonce();
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(100_000)]);
    const selection = { id, versionId };
    if (kind === "upload") {
      const length = req.headers["content-length"];
      if (length !== undefined && Number(length) > service.limit) return reject("file_size_limit");
      const source = Readable.from(req.iterator({ destroyOnReturn: false }), { objectMode: false });
      const version = await service.upload(scope, selection, Buffer.from(String(digest), "base64url").toString("hex"), source, signal);
      return json(res, 200, version);
    }
    await service.download(scope, selection, signal, async (version, body) => {
      const inline = kind === "preview" && version.image;
      res.writeHead(200, { ...cacheHeaders, "content-length": version.size,
        "content-type": inline ? version.mediaType : "application/octet-stream",
        "content-disposition": disposition(version.filename, inline),
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin",
        "referrer-policy": "no-referrer",
      });
      await pipeline(body, res, { signal });
    });
  } catch (error) {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) reject(error instanceof FileFailure ? error.code : "storage_operation_unconfirmed");
  } finally {
    if (!req.complete && !req.destroyed) req.resume();
  }
}
