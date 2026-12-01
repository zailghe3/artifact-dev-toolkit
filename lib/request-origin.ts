import { noStoreHeaders } from "./auth-core.ts";

const browserMutationMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function browserMutationRejection(request: Request, format: "json" | "form" | "binary" = "json"): Response | undefined {
  if (!browserMutationMethods.has(request.method)) return;

  const origin = new URL(request.url).origin;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (request.headers.get("origin") !== origin || (fetchSite !== null && fetchSite !== "same-origin")) {
    return Response.json({ code: "invalid_origin", error: "Request origin is invalid." }, { status: 403, headers: noStoreHeaders });
  }
  const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const expected = format === "binary" ? "application/octet-stream" : format === "json" ? "application/json" : undefined;
  if (expected && (format === "binary" || request.body !== null) && type !== expected) {
    return Response.json({ code: "unsupported_media_type", error: `Use Content-Type: ${expected}.` }, { status: 415, headers: noStoreHeaders });
  }
}
