import { skillIdSchema } from "../adt-runtime/src/skill-contract.ts";
import { MAX_SKILL_FILES, MAX_SKILL_FILE_BYTES, MAX_SKILL_PACKAGE_BYTES, SkillError, skillArchivePath, skillPathSegments, validateSkillPackage, type SkillPackage, type SkillPackageFile } from "./skill-package.ts";

const BLOCK = 512;
export const MAX_SKILL_ARCHIVE_BYTES = MAX_SKILL_PACKAGE_BYTES + 128 * BLOCK;
const zero = (bytes: Uint8Array) => bytes.every(byte => byte === 0);
const fail = (): never => { throw new SkillError("skill_invalid"); };
const ascii = (bytes: Uint8Array) => {
  const end = bytes.indexOf(0);
  const content = end < 0 ? bytes : bytes.subarray(0, end);
  if (!content.every(byte => byte >= 32 && byte <= 126) || end >= 0 && !zero(bytes.subarray(end))) fail();
  return String.fromCharCode(...content);
};
function octal(bytes: Uint8Array) {
  const value = ascii(bytes).trim();
  if (!/^[0-7]+$/.test(value)) fail();
  return Number.parseInt(value, 8);
}
function checksum(header: Uint8Array) {
  return header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
}

/** Only regular files and directories in a bounded, uncompressed POSIX ustar archive. */
export function importSkillArchive(data: Uint8Array) {
  if (data.length > MAX_SKILL_ARCHIVE_BYTES || data.length % BLOCK !== 0) fail();
  const files: SkillPackageFile[] = [];
  const directories = new Set<string>();
  let id: string | undefined;
  let entries = 0;
  for (let offset = 0; offset + BLOCK <= data.length;) {
    const header = data.subarray(offset, offset + BLOCK);
    if (zero(header)) {
      if (!id || data.length < offset + 2 * BLOCK || !zero(data.subarray(offset))) return fail();
      const filePaths = new Set(files.map(file => file.path.toLowerCase()));
      if ([...directories].some(path => filePaths.has(path))) return fail();
      return validateSkillPackage(id, files);
    }
    if (++entries > 96 || ascii(header.subarray(257, 263)) !== "ustar" ||
      ascii(header.subarray(263, 265)) !== "00" || octal(header.subarray(148, 156).subarray(0, 6)) !== checksum(header)) fail();
    const type = header[156];
    const directory = type === 53;
    if (!directory && type !== 48 && type !== 0 || !zero(header.subarray(157, 257))) fail();
    const name = ascii(header.subarray(0, 100));
    const prefix = ascii(header.subarray(345, 500));
    const joined = prefix ? `${prefix}/${name}` : name;
    const fullPath = directory ? joined.replace(/\/$/, "") : joined;
    const slash = fullPath.indexOf("/");
    const root = slash < 0 ? fullPath : fullPath.slice(0, slash);
    const path = slash < 0 ? "" : fullPath.slice(slash + 1);
    if (!skillIdSchema.safeParse(root).success || id !== undefined && id !== root || !directory && !path) fail();
    id = root;
    if (path) skillPathSegments(path);
    const size = octal(header.subarray(124, 136));
    const mode = octal(header.subarray(100, 108));
    if (!Number.isSafeInteger(size) || size > MAX_SKILL_FILE_BYTES || mode > 0o777 || directory && size !== 0) fail();
    const start = offset + BLOCK;
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
    if (offset > data.length || !zero(data.subarray(start + size, offset))) fail();
    if (directory) {
      if (directories.has(path.toLowerCase())) fail();
      directories.add(path.toLowerCase());
    } else {
      if (files.length >= MAX_SKILL_FILES) fail();
      files.push({ path, bytes: data.slice(start, start + size), executable: Boolean(mode & 0o111) });
    }
  }
  return fail();
}

export function exportSkillArchive(skill: SkillPackage) {
  const size = skill.files.reduce((sum, file) => sum + BLOCK + Math.ceil(file.bytes.length / BLOCK) * BLOCK, BLOCK * 2);
  const archive = new Uint8Array(size);
  const encode = new TextEncoder();
  let offset = 0;
  for (const file of skill.files) {
    const header = archive.subarray(offset, offset + BLOCK);
    const { name, prefix } = skillArchivePath(skill.id, file.path);
    header.set(encode.encode(prefix), 345);
    header.set(encode.encode(name));
    header.set(encode.encode(file.executable ? "0000755" : "0000644"), 100);
    header.set(encode.encode("0000000"), 108);
    header.set(encode.encode("0000000"), 116);
    header.set(encode.encode(file.bytes.length.toString(8).padStart(11, "0")), 124);
    header.set(encode.encode("00000000000"), 136);
    header[156] = 48;
    header.set(encode.encode("ustar\u000000"), 257);
    header.set(encode.encode(checksum(header).toString(8).padStart(6, "0") + "\u0000 "), 148);
    archive.set(file.bytes, offset + BLOCK);
    offset += BLOCK + Math.ceil(file.bytes.length / BLOCK) * BLOCK;
  }
  return archive;
}
