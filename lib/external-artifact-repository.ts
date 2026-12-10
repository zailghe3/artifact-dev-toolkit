import { MAX_SKILL_FILES, MAX_SKILL_FILE_BYTES, MAX_SKILL_PACKAGE_BYTES, SKILL_ROOT, skillPathSegments, validateSkillPackage, type SkillPackageFile } from "./skill-package.ts";
import {KNOWLEDGE_ROOT,parseKnowledge} from "./advisor-knowledge.ts";
import fs from "node:fs/promises";
import path from "node:path";
import {
  ALLOWED_ARTIFACT_DIRECTORIES,
  DEFAULT_ARTIFACT_BRANCH,
  DEFAULT_ARTIFACT_ROOT,
  MAX_SERIALIZED_ARTIFACT_BYTES,
  formatZodIssue,
  artifactFrontMatterSchema,
  type ArtifactMetadata as ExternalArtifactMetadata,
  type ArtifactRepositoryValidationError,
  type ArtifactRepositoryValidationResult,
} from "./artifact-contract.ts";
import { ARTIFACT_DIRECTORIES, classifyArtifactPath } from "./repository-layout.ts";
import { MarkdownFrontMatterError, parseMarkdownFrontMatter } from "./markdown-front-matter.ts";
import { z } from "zod";
import {CONNECTION_ROOT,CONNECTION_SUFFIX,parseConnectionDefinition} from "./workflow-connection-definitions.ts";
import {MCP_SERVER_ROOT,MCP_SERVER_SUFFIX,parseStoredMcpDefinition} from "./tool-definitions.ts";

export { ALLOWED_ARTIFACT_DIRECTORIES as EXTERNAL_ARTIFACT_DIRECTORIES, DEFAULT_ARTIFACT_BRANCH as DEFAULT_EXTERNAL_ARTIFACT_BRANCH, DEFAULT_ARTIFACT_ROOT as DEFAULT_EXTERNAL_ARTIFACT_ROOT };
export type { ExternalArtifactMetadata, ArtifactRepositoryValidationError, ArtifactRepositoryValidationResult };

export type ArtifactRepositoryContract = { authoritativeBranch: string; rootPath: string; directories: readonly string[]; nestedDirectories: "supported"; idUniqueness: "global" };
export const externalArtifactRepositoryContract: ArtifactRepositoryContract = { authoritativeBranch: DEFAULT_ARTIFACT_BRANCH, rootPath: DEFAULT_ARTIFACT_ROOT, directories: ALLOWED_ARTIFACT_DIRECTORIES, nestedDirectories: "supported", idUniqueness: "global" };

async function walkMarkdownFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return (await Promise.all(entries.map((entry) => {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) return walkMarkdownFiles(fullPath);
      if (entry.isFile() && entry.name.endsWith(".md")) return [fullPath];
      return [];
    }))).flat();
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
async function walkConnectionFiles(dir:string,includeSymlinks=false):Promise<string[]>{try{const entries=await fs.readdir(dir,{withFileTypes:true});return(await Promise.all(entries.map(entry=>{const full=path.join(dir,entry.name);if(entry.isDirectory())return walkConnectionFiles(full,includeSymlinks);if(entry.isFile()||includeSymlinks&&entry.isSymbolicLink())return[full];return[]}))).flat()}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return[];throw error}}
function normalizeRelative(file: string, root: string) { return path.relative(root, file).split(path.sep).join("/"); }

async function validateSkills(root: string, errors: ArtifactRepositoryValidationError[]) {
  const folder = path.join(root, SKILL_ROOT);
  let entries;
  try {
    if (!(await fs.lstat(folder)).isDirectory()) throw Error();
    entries = await fs.readdir(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push({ file: SKILL_ROOT, reason: "Skills must be stored in a real directory." });
    return;
  }
  if (entries.length > 100) {
    errors.push({ file: SKILL_ROOT, reason: "Skill catalogue exceeds its package limit." });
    return;
  }
  for (const entry of entries) {
    const files: SkillPackageFile[] = [];
    let bytes = 0;
    let visited = 0;
    async function scan(directory: string, prefix = "") {
      for (const resource of await fs.readdir(directory, { withFileTypes: true })) {
        const resourcePath = prefix + resource.name;
        const fullPath = path.join(directory, resource.name);
        skillPathSegments(resourcePath);
        if (++visited > MAX_SKILL_FILES * 8) throw Error();
        if (resource.isDirectory()) await scan(fullPath, resourcePath + "/");
        else {
          if (!resource.isFile() || files.length >= MAX_SKILL_FILES) throw Error();
          const stat = await fs.lstat(fullPath);
          if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES || (bytes += stat.size) > MAX_SKILL_PACKAGE_BYTES) throw Error();
          files.push({ path: resourcePath, bytes: await fs.readFile(fullPath), executable: Boolean(stat.mode & 0o111) });
        }
      }
    }
    try {
      if (!entry.isDirectory()) throw Error();
      await scan(path.join(folder, entry.name));
      validateSkillPackage(entry.name, files);
    } catch { errors.push({ file: `${SKILL_ROOT}/${entry.name}`, reason: "Invalid Skill package structure, metadata, or resource." }); }
  }
}

export async function validateExternalArtifactRepository(checkoutDir: string): Promise<ArtifactRepositoryValidationResult> {
  const checkoutRoot=path.resolve(checkoutDir),errors:ArtifactRepositoryValidationError[]=[],ids=new Map<string,string>();let artifactCount=0;
  const roots=ARTIFACT_DIRECTORIES.map(directory=>path.join(checkoutRoot,directory));
  const files=new Map<string,string>();for(const file of (await Promise.all(roots.map(walkMarkdownFiles))).flat())files.set(normalizeRelative(file,checkoutRoot),file);
  const retiredRoots=["artifacts/prompts","artifacts/agents","artifacts/snippets","artifacts/templates","artifacts/app-ideas","artifacts/variations","variations","_adt/agents","_adt/workflows"];
  for(const retiredRoot of retiredRoots){for(const file of await walkConnectionFiles(path.join(checkoutRoot,retiredRoot)))errors.push({file:normalizeRelative(file,checkoutRoot),reason:`Active content under retired repository location ${retiredRoot}/ is not supported.`});}
  for (const [displayPath, file] of files) {
    if (!classifyArtifactPath(displayPath)) {
      errors.push({ file: displayPath, reason: "Markdown artifact path is not canonical." });
      continue;
    }
    try {
      if ((await fs.stat(file)).size > MAX_SERIALIZED_ARTIFACT_BYTES) throw new MarkdownFrontMatterError("document_too_large");
      const { data } = parseMarkdownFrontMatter(await fs.readFile(file, "utf8"), MAX_SERIALIZED_ARTIFACT_BYTES, { timestamps: true });
      const { id } = artifactFrontMatterSchema.parse(data);
      artifactCount++;
      const previous = ids.get(id);
      if (previous) errors.push({ file: displayPath, reason: `Duplicate artifact id "${id}" already used by ${previous}.` });
      else ids.set(id, displayPath);
    } catch (error) {
      if (error instanceof z.ZodError) {
        for (const issue of error.issues) errors.push({ file: displayPath, reason: formatZodIssue(issue) });
      } else {
        const code = error instanceof MarkdownFrontMatterError ? error.code : undefined;
        const reason = code === "missing_front_matter" ? "Missing YAML front matter." :
          code === "document_too_large" ? "Markdown artifact is too large." : "Unable to parse Markdown front matter.";
        errors.push({ file: displayPath, reason });
      }
    }
  }
  const connectionIds=new Map<string,string>();
  for(const file of await walkConnectionFiles(path.join(checkoutRoot,CONNECTION_ROOT))){const displayPath=normalizeRelative(file,checkoutRoot);if(!displayPath.endsWith(CONNECTION_SUFFIX)||displayPath.split("/").length!==2){errors.push({file:displayPath,reason:"Connection definitions must use connections/<id>.connection.json."});continue}try{const definition=parseConnectionDefinition(JSON.parse(await fs.readFile(file,"utf8")),displayPath),previous=connectionIds.get(definition.id);if(previous)errors.push({file:displayPath,reason:`Duplicate connection id "${definition.id}" already used by ${previous}.`});else connectionIds.set(definition.id,displayPath)}catch(error){if(error instanceof z.ZodError)for(const issue of error.issues)errors.push({file:displayPath,reason:formatZodIssue(issue)});else errors.push({file:displayPath,reason:(error as Error).message})}}
  const toolIds=new Map<string,string>();for(const file of await walkConnectionFiles(path.join(checkoutRoot,MCP_SERVER_ROOT))){const displayPath=normalizeRelative(file,checkoutRoot);if(!displayPath.endsWith(MCP_SERVER_SUFFIX)||displayPath.split("/").length!==2){errors.push({file:displayPath,reason:"MCP definitions must use tools/<id>.mcp.json."});continue}try{const definition=parseStoredMcpDefinition(await fs.readFile(file,"utf8")),previous=toolIds.get(definition.id);if(previous)errors.push({file:displayPath,reason:`Duplicate tool integration id "${definition.id}" already used by ${previous}.`});else toolIds.set(definition.id,displayPath)}catch(error){errors.push({file:displayPath,reason:error instanceof Error&&error.message==="mcp_endpoint_invalid"?"MCP endpoints require HTTPS and must omit credentials, query parameters and fragments.":"Invalid MCP definition."})}}
  for(const file of await walkConnectionFiles(path.join(checkoutRoot,"advisor"),true)){
    const displayPath=normalizeRelative(file,checkoutRoot);
    try{if((await fs.lstat(file)).isSymbolicLink()||!displayPath.startsWith(`${KNOWLEDGE_ROOT}/`))throw Error();parseKnowledge(await fs.readFile(file,"utf8"),displayPath)}catch{errors.push({file:displayPath,reason:"Knowledge must use flat advisor/knowledge/<id>.md with valid knowledge metadata and bounded Markdown."})}
  }
  await validateSkills(checkoutRoot, errors);
  return { valid: errors.length === 0, artifactCount, errors };
}
