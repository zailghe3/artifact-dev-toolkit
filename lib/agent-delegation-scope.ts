import { z } from "zod";
import { delegationProposalSchema, delegatedStep, type DelegationProposal } from "../adt-runtime/src/agent-team-contract.ts";
import { imageModelSupported } from "../adt-runtime/src/file-contract.ts";
import type { WorkflowD1Database } from "./workflow-d1-storage.ts";

const memberSchema = z.object({id:z.string().max(80),name:z.string().max(200),revision:z.string().min(1).max(128),adapter:z.string().max(64)});
export const delegationCatalogueSchema = z.object({type:z.literal("delegation"),version:z.literal(1),members:z.array(memberSchema).max(8)});
const fileScopeSchema = z.object({id:z.string().uuid(),versionId:z.string().uuid(),mode:z.enum(["image","document","original"])});

export async function delegationFileScope(db: WorkflowD1Database, scope: {runId:string; generation:number; nodeId:string},
  refs: NonNullable<DelegationProposal["files"]>, connection: {adapter:string; defaultModel?:string}) {
  if (!refs.length) return [];
  const {runId,generation,nodeId} = scope;
  const parent = delegatedStep(nodeId) ? await db.prepare(`SELECT root_node_id,file_refs FROM agent_delegations
    WHERE run_id=? AND generation=? AND node_id=?`).bind(runId,generation,nodeId).first<{root_node_id:string;file_refs:string}>() : null;
  if (delegatedStep(nodeId) && !parent) return undefined;
  const matches = (file: {id:string;versionId:string}, ref: {id:string;versionId:string}) => file.id===ref.id && file.versionId===ref.versionId;
  if (parent) {
    const permitted = delegationProposalSchema.shape.files.safeParse(JSON.parse(parent.file_refs));
    if (!permitted.success || refs.some(ref=>!permitted.data?.some(file=>matches(file,ref)))) return undefined;
  }
  const rows = (await db.prepare(`SELECT i.file_id AS id,i.version_id AS "versionId",i.mode FROM file_execution_inputs i
    JOIN file_versions v ON v.repository_id=i.repository_id AND v.file_id=i.file_id AND v.id=i.version_id
    JOIN file_execution_agents a ON a.run_id=i.run_id AND a.node_id=? WHERE i.run_id=?`)
    .bind(parent?.root_node_id??nodeId,runId).all<z.infer<typeof fileScopeSchema>>()).results??[];
  const files = refs.map(ref=>rows.find(file=>matches(file,ref)));
  const parsed = z.array(fileScopeSchema).safeParse(files);
  if (!parsed.success || parsed.data.some(file=>file.mode==="image" && connection.adapter!=="ollama-chat" &&
    !(connection.adapter==="anthropic-messages" && imageModelSupported(connection.adapter,connection.defaultModel)))) return undefined;
  return parsed.data;
}
