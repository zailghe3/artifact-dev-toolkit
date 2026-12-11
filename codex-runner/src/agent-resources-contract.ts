import { createHash } from "node:crypto";

export const CODEX_RESOURCES_VERSION = 1;
export const MAX_CODEX_RESOURCE_BYTES = 12 * 1024 * 1024;
export const MAX_CODEX_RESOURCE_WIRE = 18 * 1024 * 1024;
export const MAX_CODEX_DELIVERABLES = 8;
export const MAX_CODEX_TOOL_ARGUMENT_BYTES = 65_536;
const sha256 = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{40}$/;
const identity = /^[A-Za-z0-9_:-]{1,256}$/;
const alias = /^[A-Za-z0-9_-]{1,64}$/;
const skillId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const outputTypes: Record<string, string> = {
  csv: "text/csv", json: "application/json", txt: "text/plain", md: "text/markdown",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
};

export type ResourceBytes = { size: number; sha256: string; base64: string };
export type CodexResources = {
  version: 1;
  planReporting?: true;
  limits: { activeMs: number; totalTokens: number };
  skills: { id: string; revision: string; commit: string; mode: "mandatory" | "selected" | "autonomous";
    files: (ResourceBytes & { path: string; executable: boolean })[] }[];
  inputs: (ResourceBytes & { id: string; versionId: string; filename: string })[];
  deliverables: boolean;
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
};
export type CodexDeliverable = ResourceBytes & { filename: string; mediaType: string };
export type CodexDelivery = { status: "ready"; files: CodexDeliverable[] } | { status: "collection_failed" };
export type CodexToolCall = { threadId: string; turnId: string; callId: string; tool: string; arguments: Record<string, unknown> };
export type CodexInvocationIdentity = Pick<CodexToolCall,"threadId"|"turnId"|"callId"> & { jobId: string };
export type CodexToolResult = { threadId: string; turnId: string; callId: string; text: string; success: boolean };

export class ResourceContractError extends Error {
  constructor() { super("invalid_request"); }
}
function invalid(): never { throw new ResourceContractError(); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function exact(value: unknown, keys: readonly string[]) {
  const v = object(value);
  if (Object.keys(v).length !== keys.length || keys.some(key => !Object.hasOwn(v, key))) return invalid();
  return v;
}
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function array(value: unknown, max: number) {
  if (!Array.isArray(value) || value.length > max) return invalid();
  return value as unknown[];
}
export const resourceHash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const resourceBytes = (bytes: Buffer): ResourceBytes =>
  ({ size: bytes.length, sha256: resourceHash(bytes), base64: bytes.toString("base64") });

export function resourceFilename(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 240 &&
    value === value.trim() && !value.startsWith(".") && !value.endsWith(".") &&
    !/[/\\\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}
export function deliverableMediaType(filename: string) {
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  return resourceFilename(filename) && filename.includes(".") && Object.hasOwn(outputTypes, ext) ? outputTypes[ext] : undefined;
}

function validateBytes(value: Record<string, unknown>, available: number) {
  if (typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > available ||
      !matches(value.sha256, sha256) || typeof value.base64 !== "string" || value.base64.length !== Math.ceil(value.size / 3) * 4)
    return invalid();
  const bytes = Buffer.from(value.base64, "base64");
  if (bytes.length !== value.size || bytes.toString("base64") !== value.base64 || resourceHash(bytes) !== value.sha256) return invalid();
  return bytes;
}
const contentKeys = ["size", "sha256", "base64"];

export function parseCodexResources(value: unknown): CodexResources {
  const fields = ["version", "skills", "inputs", "deliverables", "tools", "limits"];
  if (Object.hasOwn(object(value),"planReporting")) fields.push("planReporting");
  const v = exact(value,fields);
  if (v.planReporting !== undefined && v.planReporting !== true) return invalid();
  if (v.version !== CODEX_RESOURCES_VERSION || typeof v.deliverables !== "boolean") return invalid();
  const limits = exact(v.limits,["activeMs","totalTokens"]);
  if(!Number.isSafeInteger(limits.activeMs)||Number(limits.activeMs)<1000||Number(limits.activeMs)>3600000||
     !Number.isSafeInteger(limits.totalTokens)||Number(limits.totalTokens)<1||Number(limits.totalTokens)>10000000)return invalid();
  let available = MAX_CODEX_RESOURCE_BYTES;
  const skills = array(v.skills, 16);
  const skillIds = new Set<string>();
  for (const item of skills) {
    const skill = exact(item, ["id", "revision", "commit", "mode", "files"]);
    if (!matches(skill.id, skillId) || skill.id.length > 64 || skillIds.has(skill.id) ||
        !matches(skill.revision, revision) || !matches(skill.commit, revision) ||
        !["mandatory", "selected", "autonomous"].includes(String(skill.mode))) return invalid();
    skillIds.add(skill.id);
    let total = 0;
    const paths = new Set<string>();
    const files = array(skill.files, 48);
    for (const item of files) {
      const file = exact(item, [...contentKeys, "path", "executable"]);
      if (typeof file.path !== "string" || file.path.length > 240 || !file.path.split("/").every(segment =>
        /^[A-Za-z0-9_-][A-Za-z0-9_. -]{0,79}$/.test(segment) && !/[ .]$/.test(segment)) ||
        typeof file.executable !== "boolean" || paths.has(file.path.toLowerCase())) return invalid();
      paths.add(file.path.toLowerCase());
      const bytes = validateBytes(file, Math.min(available, 262_144));
      if (file.path.toLowerCase() === "skill.md" &&
          (file.path !== "SKILL.md" || file.executable || bytes.length === 0 || bytes.length > 24 * 1024)) return invalid();
      total += bytes.length;
      available -= bytes.length;
    }
    if (!paths.has("skill.md") || total > 1024 * 1024 ||
        [...paths].some(path => path.split("/").some((_, index, parts) => index > 0 && paths.has(parts.slice(0, index).join("/")))))
      return invalid();
    if (skillTreeId(files as CodexResources["skills"][number]["files"]) !== skill.revision) return invalid();
  }
  const ids = new Set<unknown>();
  for (const item of array(v.inputs, 8)) {
    const file = exact(item, [...contentKeys, "id", "versionId", "filename"]);
    if (!matches(file.id, /^[a-f0-9-]{36}$/) || !matches(file.versionId, /^[a-f0-9-]{36}$/) ||
        !resourceFilename(file.filename) || ids.has(file.id)) return invalid();
    ids.add(file.id);
    available -= validateBytes(file, available).length;
  }
  const names = new Set<string>();
  for (const item of array(v.tools, 132)) {
    const tool = exact(item, ["name", "description", "inputSchema"]);
    if (!matches(tool.name, alias) || names.has(tool.name) || typeof tool.description !== "string" ||
        Buffer.byteLength(tool.description) > 4096 ||
        Buffer.byteLength(JSON.stringify(object(tool.inputSchema))) > 32_768) return invalid();
    names.add(tool.name);
  }
  return v as CodexResources;
}

function gitObject(type: "tree" | "blob", bytes: Buffer) {
  return createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest();
}
type Tree = Map<string, Tree | { executable: boolean; hash: Buffer }>;
export function skillTreeId(files: CodexResources["skills"][number]["files"]) {
  const root: Tree = new Map();
  for (const file of files) {
    const parts = file.path.split("/");
    const filename = parts.pop()!;
    let tree = root;
    for (const part of parts) {
      const child = tree.get(part) ?? new Map();
      if (!(child instanceof Map)) return invalid();
      tree.set(part, child);
      tree = child;
    }
    tree.set(filename, { executable: file.executable, hash: gitObject("blob", Buffer.from(file.base64, "base64")) });
  }
  const hashTree = (tree: Tree): Buffer => {
    const sorted = [...tree].sort(([a, left], [b, right]) => Buffer.compare(
      Buffer.from(left instanceof Map ? a + "/" : a), Buffer.from(right instanceof Map ? b + "/" : b)));
    return gitObject("tree", Buffer.concat(sorted.flatMap(([name, entry]) => entry instanceof Map ?
      [Buffer.from(`40000 ${name}\0`), hashTree(entry)] :
      [Buffer.from(`${entry.executable ? "100755" : "100644"} ${name}\0`), entry.hash])));
  };
  return hashTree(root).toString("hex");
}

export function parseCodexDelivery(value: unknown): CodexDelivery {
  if (object(value).status === "collection_failed") return exact(value, ["status"]) as CodexDelivery;
  const v = exact(value, ["status", "files"]);
  if (v.status !== "ready") return invalid();
  const files = array(v.files, MAX_CODEX_DELIVERABLES);
  const seen = new Set<string>();
  let available = MAX_CODEX_RESOURCE_BYTES;
  for (const item of files) {
    const file = exact(item, [...contentKeys, "filename", "mediaType"]);
    if (typeof file.filename !== "string" || !deliverableMediaType(file.filename) ||
        file.mediaType !== deliverableMediaType(file.filename) || seen.has(file.filename.toLowerCase())) return invalid();
    seen.add(file.filename.toLowerCase());
    available -= validateBytes(file, available).length;
  }
  return v as CodexDelivery;
}
export function codexDeliveryDigest(delivery: Extract<CodexDelivery,{status:"ready"}>) {
  const manifest=delivery.files.map(({filename,mediaType,size,sha256})=>[filename,mediaType,size,sha256])
    .sort(([a],[b])=>String(a)<String(b)?-1:String(a)>String(b)?1:0);
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

export function parseCodexToolCall(value: unknown, upstream = false): CodexToolCall {
  const v = exact(value, ["threadId", "turnId", "callId", "tool", "arguments", ...(upstream ? ["namespace"] : [])]);
  if (![v.threadId, v.turnId, v.callId].every(item => matches(item, identity)) || !matches(v.tool, alias) ||
      (upstream && v.namespace !== null) ||
      Buffer.byteLength(JSON.stringify(object(v.arguments))) > MAX_CODEX_TOOL_ARGUMENT_BYTES) return invalid();
  return { threadId: v.threadId, turnId: v.turnId, callId: v.callId, tool: v.tool, arguments: v.arguments } as CodexToolCall;
}
export function parseCodexToolResult(value: unknown): CodexToolResult {
  const v = exact(value, ["threadId", "turnId", "callId", "text", "success"]);
  if (![v.threadId, v.turnId, v.callId].every(item => matches(item, identity)) ||
      typeof v.text !== "string" || Buffer.byteLength(v.text) > 128_000 || typeof v.success !== "boolean") return invalid();
  return v as CodexToolResult;
}
