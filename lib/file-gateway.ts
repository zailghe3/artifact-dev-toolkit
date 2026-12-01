import { FILE_CONTROL_PATH, FILE_TRANSFER_PATH, fileChecksum, fileFailureCodes, fileSelection,
  type FileCommand, type FileFailureCode, type FileSelection } from "../adt-runtime/src/file-contract.ts";
import { boundedJson, runtimeServiceTarget, signedDigestHeaders, signedHeaders, type ADTRuntimeConfiguration } from "./adt-runtime-client.ts";
import { noStoreHeaders } from "./auth-core.ts";

type Scope = { repositoryId: number; actorId: number };
const response = (code: FileFailureCode) => Response.json({ code, error: fileFailureCodes[code][1] },
  { status: fileFailureCodes[code][0], headers: noStoreHeaders });
export const fileError = response;
const emptyDigest = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";
function asDigest(hex: string) {
  return btoa(String.fromCharCode(...Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16))))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function relay(config: ADTRuntimeConfiguration, method: string, path: string, input: {
  body?: string | ReadableStream<Uint8Array>; digest?: string; binary?: boolean; signal?: AbortSignal;
}, fetcher: typeof fetch) {
  const target = runtimeServiceTarget(config.baseUrl, config.authSecret, path);
  if (!target || !config.authSecret) return response("storage_not_configured");
  try {
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const headers = input.digest
      ? { ...await signedDigestHeaders(config.authSecret, method, path, input.digest, nonce), "content-type": "application/octet-stream" }
      : await signedHeaders(config.authSecret, method, path, typeof input.body === "string" ? input.body : "", nonce);
    const timeout = AbortSignal.timeout(method === "POST" ? 110_000 : 115_000);
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
    const result = await fetcher(target, { method, headers, body: input.body, redirect: "manual", signal,
      ...(input.body instanceof ReadableStream ? { duplex: "half" } : {}) });
    if (result.ok && input.binary && result.headers.has("content-disposition")) {
      const outgoing = new Headers(noStoreHeaders);
      for (const name of ["content-type", "content-length", "content-disposition", "content-security-policy",
        "cross-origin-resource-policy", "referrer-policy", "x-content-type-options"]) {
        const value = result.headers.get(name);
        if (value) outgoing.set(name, value);
      }
      return new Response(result.body, { status: 200, headers: outgoing });
    }
    if (!result.headers.get("content-type")?.startsWith("application/json")) {
      await result.body?.cancel().catch(() => undefined);
      return response("storage_operation_unconfirmed");
    }
    const value = await boundedJson(result, 262_144);
    if (result.ok && !input.binary) return Response.json(value, { headers: noStoreHeaders });
    const code = (value as { code?: unknown } | null)?.code;
    return typeof code === "string" && Object.hasOwn(fileFailureCodes, code) ? response(code as FileFailureCode) : response("storage_operation_unconfirmed");
  } catch { return response("storage_operation_unconfirmed"); }
}

export function gatewayFileCommand(config: ADTRuntimeConfiguration, scope: Scope, command: FileCommand, fetcher = fetch) {
  return relay(config, "POST", FILE_CONTROL_PATH, { body: JSON.stringify({ ...scope, command }) }, fetcher);
}
export function gatewayFileTransfer(config: ADTRuntimeConfiguration, scope: Scope, selection: FileSelection,
  kind: "upload" | "download" | "preview", request: Request, fetcher = fetch) {
  if (!fileSelection.safeParse(selection).success) return Promise.resolve(response("invalid_request"));
  const path = `${FILE_TRANSFER_PATH}/${scope.repositoryId}/${scope.actorId}/${selection.id}/${selection.versionId}/${kind}`;
  if (kind !== "upload") return relay(config, "GET", path, { digest: emptyDigest, binary: true, signal: request.signal }, fetcher);
  const checksum = fileChecksum.safeParse(request.headers.get("x-adt-file-sha256"));
  if (!checksum.success || request.headers.get("content-type") !== "application/octet-stream")
    return Promise.resolve(response("invalid_request"));
  return relay(config, "PUT", path, { body: request.body ?? new ReadableStream({ start(controller) { controller.close(); } }),
    digest: asDigest(checksum.data), signal: request.signal }, fetcher);
}
