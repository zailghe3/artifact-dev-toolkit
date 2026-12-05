import {ZodError} from "zod";
import {noStoreHeaders} from "./auth-core.ts";
import {RuntimeManagementError} from "./runtime-service-client.ts";
import {managementObservationSchema} from "../adt-runtime/src/runtime-control-contract.ts";
import {classifyKnowledgeFailure} from "../adt-runtime/src/knowledge-search-contract.ts";
import {executionFailureCauseSchema,executionFailureEvidenceSchema,type ExecutionFailureCause} from "../adt-runtime/src/provider-execution.ts";

export function knowledgeRuntimeFailure(error:unknown){
 const observation=error instanceof RuntimeManagementError?managementObservationSchema.safeParse(error.observation).data:undefined;
 const cause=executionFailureCauseSchema.safeParse(observation?.cause).data;
 if(observation?.execution)return {...observation.execution,stage:"query" as const};
 if(cause)return {component:"adt_runtime" as const,cause,stage:"query" as const};
 return classifyKnowledgeFailure(error,"query","knowledge_index_query_failed");
}

export function knowledgeError(error:unknown,secondaryCause?:ExecutionFailureCause){
 const code=error instanceof ZodError?"knowledge_invalid":error instanceof Error?error.message:"knowledge_unavailable";
 const errors:Record<string,[number,string]>={
  knowledge_secret_rejected:[400,"Publication blocked: remove detected credentials or authentication material, save the edited draft and review again."],
  embedding_settings_invalid:[422,"The Connection, model or dimensions could not be verified. Check the provider configuration and try again."],
  knowledge_settings_conflict:[409,"Knowledge settings changed. Reload Settings before saving."],
  knowledge_invalid:[400,"Knowledge metadata or Markdown is invalid. Check the ID, type, status and references."],
  knowledge_too_large:[413,"Knowledge must fit within 32 KiB, including metadata."],body_too_large:[413,"The proposal is too large."],invalid_json:[400,"The request is invalid."],
  permission_denied:[403,"Current repository authority is required."],
  knowledge_review_required:[409,"Review the saved proposal again before explicitly approving publication."],
  knowledge_verification_unconfirmed:[409,"Current verification evidence could not be confirmed. Recheck the implementation and review its findings before publishing as verified knowledge."],
  knowledge_conflict:[409,"Knowledge or proposal changed. Open the current Git entry and prepare a new review."],
  knowledge_proposal_not_found:[404,"Proposal not found in this repository for your account."],
  knowledge_publish_uncertain:[503,"Publication outcome is uncertain. Inspect the Git entry before preparing another proposal. ADT will not retry this publication."],
  knowledge_library_limit:[503,"Knowledge search exceeds the bounded library scan. Retrieve a specific entry by ID or reduce the library size."],
 };
 const known=Object.hasOwn(errors,code);
 const [status,defaultMessage]=known?errors[code]:[503,"Knowledge is temporarily unavailable."];
 const runtime=error instanceof RuntimeManagementError?error:undefined;
 const observation=runtime?managementObservationSchema.safeParse(runtime.observation).data:undefined;
 const execution=observation?.execution??(error instanceof Error&&"executionEvidence" in error?executionFailureEvidenceSchema.safeParse(error.executionEvidence).data:undefined);
 const message=code==="knowledge_publish_uncertain"&&execution?.outcome==="completed"?
  "Git accepted the publication. ADT could not verify the saved proposal state.":defaultMessage;
 const executionDiagnostic=secondaryCause?{...execution,cause:execution?.cause??knowledgeRuntimeFailure(error).cause,
  secondaryCause:execution?.secondaryCause??secondaryCause}:execution;
 const diagnostic=observation&&executionDiagnostic?{...observation,execution:executionDiagnostic}:observation;
 return Response.json({error:message,code:known?code:"knowledge_unavailable",executionDiagnostic,
  diagnostic,operation:runtime?.operation,requestId:observation?.requestId},{status,headers:noStoreHeaders});
}
