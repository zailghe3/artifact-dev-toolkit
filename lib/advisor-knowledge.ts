import {z} from "zod";
import {evidenceSourceSchema} from "../adt-runtime/src/evidence-contract.ts";
import type {knowledgeQuerySchema} from "../adt-runtime/src/knowledge-search-contract.ts";
import {parseMarkdownFrontMatter,serializeMarkdownFrontMatter} from "./markdown-front-matter.ts";

export const KNOWLEDGE_ROOT="advisor/knowledge",MAX_KNOWLEDGE_BYTES=32768;
export const knowledgeId=z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const references=z.array(knowledgeId).max(32).default([]);
export const knowledgeMetadataSchema=z.object({
 id:knowledgeId,title:z.string().trim().min(1).max(160),type:z.enum(["decision","principle","finding","design"]),
 tags:z.array(z.string().trim().min(1).max(40)).max(16).default([]),status:z.enum(["active","resolved","superseded"]),
 workflowIds:references,agentIds:references,runIds:z.array(z.string().uuid()).max(32).default([]),related:references,supersedes:references,
 evidence:z.array(z.object({revision:z.string().min(1).max(128),source:z.string().min(1).max(240)}).strict()).max(16).default([]),
 stage:z.enum(["observation","hypothesis","recommendation","accepted","rejected","implemented","verified","practice"]).optional(),
 applicableRevisions:z.array(z.object({kind:z.enum(["agent","workflow"]),id:knowledgeId,revision:z.string().min(1).max(128)}).strict()).max(24).optional(),
 relationships:z.array(z.object({kind:z.enum(["supersedes","contradicts","duplicates","supports"]),id:knowledgeId}).strict()).max(24).optional(),
 evidenceSources:z.array(evidenceSourceSchema).max(16).optional(), verifiedAt:z.iso.datetime().optional(),
 createdAt:z.string().datetime().optional(),updatedAt:z.string().datetime().optional(),
}).strict().superRefine((v,c)=>{if(v.related.includes(v.id)||v.supersedes.includes(v.id)||v.relationships?.some(relationship=>relationship.id===v.id))c.addIssue({code:"custom",message:"An entry cannot reference itself."})});
export const knowledgeDocumentSchema=z.object({metadata:knowledgeMetadataSchema,body:z.string().trim().min(1).max(MAX_KNOWLEDGE_BYTES)}).strict();
export type KnowledgeDocument=z.infer<typeof knowledgeDocumentSchema>;
export type KnowledgeEntry=KnowledgeDocument&{path:string;fileSha:string;revision:string;sourceUrl?:string};
export function knowledgePath(id:string){return `${KNOWLEDGE_ROOT}/${knowledgeId.parse(id)}.md`}
export function isKnowledgePath(path:string){return /^advisor\/knowledge\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(path)&&path.length<=KNOWLEDGE_ROOT.length+1+80+3}
export function serializeKnowledge(input:unknown){
 const document=knowledgeDocumentSchema.parse(input);
 try{return serializeMarkdownFrontMatter(document.metadata,`${document.body}\n`,MAX_KNOWLEDGE_BYTES)}
 catch{throw Error("knowledge_too_large")}
}
export function parseKnowledge(markdown:string,path:string):KnowledgeDocument{
 if(!isKnowledgePath(path)||Buffer.byteLength(markdown)>MAX_KNOWLEDGE_BYTES)throw Error("knowledge_invalid");
 try{
  const parsed=parseMarkdownFrontMatter(markdown,MAX_KNOWLEDGE_BYTES);
  const document=knowledgeDocumentSchema.parse({metadata:parsed.data,body:parsed.body});
  if(knowledgePath(document.metadata.id)!==path)throw Error("knowledge_invalid");
  return document;
 }catch{throw Error("knowledge_invalid")}
}
export type KnowledgeQuery=z.infer<typeof knowledgeQuerySchema>;
export function knowledgeApplicability(metadata: KnowledgeEntry["metadata"], query: KnowledgeQuery): "matching_revision" | "review_revision" | "revision_unspecified" {
 const subjects = [
  { kind: "workflow", id: query.workflowId, revision: query.workflowRevision },
  { kind: "agent", id: query.agentId, revision: query.agentRevision },
 ].flatMap(subject => {
   if (!subject.id || !subject.revision) return [];
   const entries = metadata.applicableRevisions?.filter(item => item.kind === subject.kind && item.id === subject.id) ?? [];
   return entries.length ? [entries.some(item => item.revision === subject.revision)] : [];
 });
 return subjects.length ? subjects.every(Boolean) ? "matching_revision" : "review_revision" : "revision_unspecified";
}

export type KnowledgeLifecycle = {
 effectiveStatus: KnowledgeQuery["status"] | "unchecked";
 supersededBy: { id: string; title: string; revision: string; fileSha: string; sourceUrl?: string }[];
 warnings: string[];
};
type ProjectedEntry = KnowledgeEntry & { lifecycle: KnowledgeLifecycle };

/** Resolve relationships within one authoritative Git snapshot. Published documents stay immutable. */
export function projectKnowledge(entries: readonly KnowledgeEntry[]): ProjectedEntry[] {
 const byId = new Map(entries.map(entry => [entry.metadata.id, entry]));
 const successors = new Map<string, Set<string>>();
 const warnings = new Map<string, Set<string>>();
 const review = new Set<string>();
 function warn(id: string, message: string) {
  const messages = warnings.get(id) ?? new Set<string>();
  messages.add(message);
  warnings.set(id, messages);
 }
 for (const { metadata } of entries) {
  const links = metadata.relationships ?? [];
  for (const link of links) {
   if (!byId.has(link.id)) warn(metadata.id, `Missing related entry ${link.id}.`);
  }
  for (const id of new Set([...metadata.supersedes, ...links.filter(link => link.kind === "supersedes").map(link => link.id)])) {
   if (!byId.has(id) || id === metadata.id || metadata.stage === "rejected") {
    warn(metadata.id, `Supersession of ${id} could not be applied.`);
    continue;
   }
   const incoming = successors.get(id) ?? new Set<string>();
   incoming.add(metadata.id);
   successors.set(id, incoming);
  }
 }
 function reachable(id: string) {
  const seen = new Set<string>();
  const pending = [...successors.get(id) ?? []];
  while (pending.length) {
   const next = pending.pop()!;
   if (seen.has(next)) continue;
   seen.add(next);
   pending.push(...successors.get(next) ?? []);
  }
  return seen;
 }
 const paths = new Map([...byId.keys()].map(id => [id, reachable(id)]));
 for (const [id, following] of paths) {
  if (following.has(id)) {
   review.add(id);
   warn(id, "Cyclic supersession requires review.");
  }
  const latest = [...following].filter(next => !paths.get(next)?.size);
  if (latest.length > 1) {
   warn(id, "Multiple superseding entries require review.");
   for (const next of latest) {
    review.add(next);
    warn(next, `Competing supersession of ${id} requires review.`);
   }
  }
  if (following.size && latest.length === 0) warn(id, "No final superseding entry could be established.");
 }
 return entries.map(entry => {
  const { id, status } = entry.metadata;
  const direct = [...successors.get(id) ?? []].filter(next => next !== id).sort();
  const supersededBy = direct.slice(0, 12).map(next => {
   const { metadata, revision, fileSha, sourceUrl } = byId.get(next)!;
   return { id: next, title: metadata.title, revision, fileSha, sourceUrl };
  });
  const effectiveStatus = status === "superseded" ? status : review.has(id) ? "review_required" : direct.length ? "superseded" : status;
  return { ...entry, lifecycle: { effectiveStatus, supersededBy, warnings: [...warnings.get(id) ?? []].slice(0, 12) } };
 });
}

export function knowledgeCandidates(entries: readonly KnowledgeEntry[], query: KnowledgeQuery) {
 return projectKnowledge(entries).filter(({ metadata, lifecycle }) => {
  const status = lifecycle.effectiveStatus;
  return (query.status ? status === query.status : query.includeHistorical || status === "active" || status === "resolved") &&
   (!query.type || metadata.type === query.type) &&
   (!query.workflowId || metadata.workflowIds.includes(query.workflowId)) &&
   (!query.agentId || metadata.agentIds.includes(query.agentId)) &&
   (!query.tags || query.tags.every(tag => metadata.tags.includes(tag)));
 });
}

export function knowledgeExcerpt(entry: ProjectedEntry, query: KnowledgeQuery, excerpt: string) {
 const { metadata, path, fileSha, revision, sourceUrl, lifecycle } = entry;
 return { metadata, path, fileSha, revision, sourceUrl, lifecycle, applicability: knowledgeApplicability(metadata, query), excerpt };
}

export function knowledgePage<T extends ReturnType<typeof knowledgeExcerpt> & { score?: number }>(matches: T[], query: KnowledgeQuery) {
 const { offset = 0, limit = 10 } = query;
 const applicability = { matching_revision: 2, revision_unspecified: 1, review_revision: 0 };
 const exact = query.query?.trim().toLowerCase();
 matches.sort((a, b) => Number(b.metadata.id === exact) - Number(a.metadata.id === exact) ||
  applicability[b.applicability] - applicability[a.applicability] || (b.score ?? 0) - (a.score ?? 0) || a.metadata.id.localeCompare(b.metadata.id));
 const results = matches.slice(offset, offset + limit);
 while (results.length > 1 && Buffer.byteLength(JSON.stringify(results)) > 96_000) results.pop();
 return { results, nextOffset: offset + results.length < matches.length ? offset + results.length : null, untrusted: true };
}

export function searchKnowledge(entries: KnowledgeEntry[], query: KnowledgeQuery) {
 const terms = (query.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
 const matches = knowledgeCandidates(entries, query).flatMap(entry => {
  const text = `${entry.metadata.id} ${entry.metadata.title} ${entry.metadata.tags.join(" ")} ${entry.body}`.toLowerCase();
  return terms.every(term => text.includes(term)) ? [knowledgeExcerpt(entry, query, entry.body.replace(/\s+/g, " ").slice(0, 240))] : [];
 });
 return knowledgePage(matches, query);
}
