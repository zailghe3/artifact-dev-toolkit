import { z } from "zod";
import { MAX_SKILL_PATH, skillIdSchema, type SkillInitialPolicyConflict } from "../adt-runtime/src/skill-contract.ts";
import { parseMarkdownFrontMatter } from "./markdown-front-matter.ts";

export const SKILL_ROOT = "skills";
export const SKILL_ENTRY = "SKILL.md";
export const MAX_SKILL_FILES = 48;
export const MAX_SKILL_FILE_BYTES = 256 * 1024;
export const MAX_SKILL_PACKAGE_BYTES = 1024 * 1024;
export const MAX_SKILL_ENTRY_BYTES = 24 * 1024;
export { MAX_SKILL_PATH };

const textExtension = /\.(?:md|mdx|txt|rst|json|jsonl|ya?ml|toml|ini|xml|csv|tsv|html?|css|svg|sql|sh|bash|zsh|ps1|bat|cmd|py|rb|pl|lua|r|go|rs|java|c|cpp|h|cs|js|mjs|cjs|jsx|ts|tsx)$/i;
const binaryExtension = /\.(?:png|gif|jpe?g|webp|avif|ico|pdf|woff2?|ttf|otf|docx|xlsx|pptx)$/i;
const plainFile = /^(?:licen[cs]e|readme|notice|authors|copying|makefile|dockerfile)$/i;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const scriptExtension = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|rb|pl|lua|r|m?js|cjs)$/i;
const decoder = new TextDecoder("utf-8", { fatal: true });

export class SkillError extends Error {
  readonly code: SkillInitialPolicyConflict | "skill_invalid" | "skill_missing" | "skill_changed" | "skill_unavailable" | "skill_conflict" | "skill_unsupported" | "skill_configuration" | "skill_mutation_uncertain" | "skill_read_denied" | "skill_mode_publish_denied";
  constructor(code: SkillError["code"]) {
    super(code);
    this.code = code;
  }
}

export type SkillPackageFile = { path: string; bytes: Uint8Array; executable?: boolean };
export type SkillPackage = ReturnType<typeof validateSkillPackage>;

const metadataSchema = z.object({
  name: skillIdSchema,
  description: z.string().trim().min(1).max(1024),
  license: z.string().trim().min(1).max(1024).optional(),
  compatibility: z.string().trim().min(1).max(500).optional(),
  metadata: z.record(z.string().max(100), z.string().max(2048)).optional(),
  "allowed-tools": z.string().trim().min(1).max(1024).optional(),
}).strict();

export function skillPathSegments(path: string) {
  const segments = path.split("/");
  if (path.length > MAX_SKILL_PATH || segments.length > 9 || segments.some(part =>
    !/^[A-Za-z0-9_-][A-Za-z0-9_. -]{0,79}$/.test(part) || /[ .]$/.test(part) || reserved.test(part))) {
    throw new SkillError("skill_invalid");
  }
  return segments;
}

export function skillFileKind(path: string) {
  const name = skillPathSegments(path).at(-1)!;
  if (textExtension.test(name) || plainFile.test(name) || path.startsWith("scripts/") && !name.includes(".")) return "text";
  if (binaryExtension.test(name)) return "binary";
  throw new SkillError("skill_invalid");
}

export function isSkillScript(file: Pick<SkillPackageFile, "path" | "executable">) {
  return Boolean(file.executable || file.path.startsWith("scripts/") || scriptExtension.test(file.path));
}

export function decodeSkillText(bytes: Uint8Array) {
  try {
    const text = decoder.decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw new SkillError("skill_invalid");
    return text;
  } catch { throw new SkillError("skill_invalid"); }
}

export function parseSkillEntry(id: string, bytes: Uint8Array) {
  try {
    const { data, body } = parseMarkdownFrontMatter(decodeSkillText(bytes), MAX_SKILL_ENTRY_BYTES);
    const metadata = metadataSchema.parse(data);
    if (metadata.name !== id || !body.trim()) throw new SkillError("skill_invalid");
    return { metadata, instructions: body };
  } catch { throw new SkillError("skill_invalid"); }
}

export function validateSkillPaths(files: readonly { path: string; size: number }[]) {
  if (!files.length || files.length > MAX_SKILL_FILES) throw new SkillError("skill_invalid");
  const paths = new Map<string, string>();
  const directories = new Map<string, string>();
  let total = 0;
  for (const file of files) {
    const segments = skillPathSegments(file.path);
    const key = file.path.toLowerCase();
    skillFileKind(file.path);
    if (paths.has(key) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_SKILL_FILE_BYTES ||
      (total += file.size) > MAX_SKILL_PACKAGE_BYTES) throw new SkillError("skill_invalid");
    paths.set(key, file.path);
    for (let depth = 1; depth < segments.length; depth++) {
      const directory = segments.slice(0, depth).join("/");
      const folded = directory.toLowerCase();
      if (directories.has(folded) && directories.get(folded) !== directory) throw new SkillError("skill_invalid");
      directories.set(folded, directory);
    }
  }
  if (paths.get("skill.md") !== SKILL_ENTRY || [...directories.keys()].some(path => paths.has(path))) throw new SkillError("skill_invalid");
}

export function skillArchivePath(id: string, path: string) {
  const fullPath = `${id}/${path}`;
  if (fullPath.length <= 100) return { name: fullPath, prefix: "" };
  const split = fullPath.lastIndexOf("/", 155);
  if (split < fullPath.length - 101) throw new SkillError("skill_invalid");
  return { name: fullPath.slice(split + 1), prefix: fullPath.slice(0, split) };
}

export function validateSkillPackage(id: string, files: SkillPackageFile[]) {
  if (!skillIdSchema.safeParse(id).success) throw new SkillError("skill_invalid");
  validateSkillPaths(files.map(file => ({ path: file.path, size: file.bytes.length })));
  for (const file of files) {
    skillArchivePath(id, file.path);
    if (skillFileKind(file.path) === "text") decodeSkillText(file.bytes);
    else if (file.executable || !file.bytes.length) throw new SkillError("skill_invalid");
    if (file.path === SKILL_ENTRY && file.executable) throw new SkillError("skill_invalid");
  }
  return { id, files, ...parseSkillEntry(id, files.find(file => file.path === SKILL_ENTRY)!.bytes) };
}
