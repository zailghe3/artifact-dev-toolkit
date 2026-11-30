import {getProviderConnectionType} from "./provider-connection-types.ts";
import {executionFailureEvidenceSchema} from "../adt-runtime/src/provider-execution.ts";
import type {ProviderModelService} from "./provider-model-service.ts";
import type {AgentProviderAdapter,ConnectionTestResult,FailureCategory} from "./workflow-adapter.ts";
import type {WorkflowProviderConnectionStore} from "./workflow-provider-connection-store.ts";

const unavailable={ok:false,category:"connection_unavailable",safeMessage:"Connection is not configured."} satisfies ConnectionTestResult;
const resolverMessages:Partial<Record<FailureCategory,string>>={authentication_failed:"Microsoft authentication failed; reconnect the account.",permission_denied:"Microsoft denied permission. Check tenant enablement and administrator consent.",rate_limited:"Microsoft identity service rate limited the request.",provider_unavailable:"Microsoft identity service is temporarily unavailable.",provider_timeout:"Microsoft identity service timed out.",malformed_response:"Microsoft identity service returned an invalid response.",configuration_invalid:"The delegated connection configuration is invalid."};

function connectionTestEvidence(error:unknown){
 if(!(error instanceof Error))return;
 return executionFailureEvidenceSchema.safeParse("executionEvidence" in error?error.executionEvidence:"evidence" in error?error.evidence:undefined).data;
}

/** Resolves a credential transiently and invokes only an adapter's diagnostic capability. */
export async function testWorkflowConnection(connectionKey:string,store:Pick<WorkflowProviderConnectionStore,"resolveForExecution">,adapters:Map<string,AgentProviderAdapter>,models?:Pick<ProviderModelService,"validateForPolicy">):Promise<ConnectionTestResult>{
  let connection;
  try{connection=await store.resolveForExecution(connectionKey);}catch(error){
   const category=error instanceof Error&&"category" in error&&typeof error.category==="string"?error.category as FailureCategory:undefined;
   const executionEvidence=connectionTestEvidence(error);
   if(category&&Object.hasOwn(resolverMessages,category))return{ok:false,category,safeMessage:resolverMessages[category]!,executionEvidence};
   return executionEvidence?{...unavailable,executionEvidence}:unavailable;
  }
  const type=getProviderConnectionType(connection.adapter);
  if(type?.model.location==="adt-runtime")try{if(!models)return unavailable;await models.validateForPolicy(type,connection.credential,connection.defaultModel,connection.providerConfiguration);return{ok:true,outputText:"Selected model is available through ADT Runtime."}}catch(error){const category=error instanceof Error&&"category" in error&&typeof error.category==="string"?error.category as FailureCategory:"connection_unavailable";const executionEvidence=connectionTestEvidence(error);return{ok:false,category,safeMessage:category==="model_unavailable"?"The selected model is unavailable on this Ollama endpoint.":"Ollama model commissioning failed safely.",...(executionEvidence?{executionEvidence}:{})}}
  const adapter=adapters.get(connection.adapter);
  if(!adapter?.testConnection)return unavailable;
  try{return await adapter.testConnection(connection);}catch(error){
   return{ok:false,category:"internal_error",safeMessage:"Connection test could not be completed.",executionEvidence:connectionTestEvidence(error)};
  }
}
