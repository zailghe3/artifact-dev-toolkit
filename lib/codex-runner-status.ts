import {CodexRunnerError,type CodexRunnerClient,type RunnerAuthStatus,type RunnerCapabilities,type RunnerFailureDetails,type RunnerTransportReason} from "./codex-runner-client.ts";
import {evaluateRunnerCompatibility,type RunnerCompatibility} from "./codex-runner-compatibility.ts";

export type CodexConnectionState="configuration-missing"|"unavailable"|"update-required"|"disconnected"|"waiting"|"connected";
export interface SafeCodexConnectionStatus{state:CodexConnectionState;label:string;capabilities?:RunnerCapabilities;compatibility?:RunnerCompatibility;auth?:RunnerAuthStatus;issue?:{stage:StatusStage;cause:RunnerFailureDetails;transport?:RunnerTransportReason}}

type StatusStage="configuration"|"capabilities"|"auth_status";
type StatusClient=Pick<CodexRunnerClient,"capabilities"|"authStatus">;
type StatusLogger=(message:string)=>void;
type StatusDependencies={clientFactory:()=>StatusClient|Promise<StatusClient>;logger?:StatusLogger};

function errorCategory(error:unknown){
 return error instanceof CodexRunnerError?error.category:"runner_unavailable";
}

function logFailure(logger:StatusLogger,stage:StatusStage,error:unknown){
 logger(JSON.stringify({event:"codex_runner_status_failed",stage,category:errorCategory(error),...(error instanceof CodexRunnerError&&error.transport?{transport:error.transport}:{})}));
}

function statusIssue(stage:StatusStage,error:unknown):SafeCodexConnectionStatus["issue"]{
 if(!(error instanceof CodexRunnerError)||!error.details.failureCause&&!error.transport)return;
 return {stage,cause:error.details,transport:error.transport};
}

function safeFailureStatus(error:unknown):SafeCodexConnectionStatus{
 if(error instanceof CodexRunnerError&&error.category==="configuration_missing")return{state:"configuration-missing",label:"Runner configuration missing"};
 if(error instanceof CodexRunnerError&&error.category==="runner_update_required")return{state:"update-required",label:"Runner update required"};
 return{state:"unavailable",label:"Runner unavailable"};
}

export async function getSafeCodexConnectionStatus(dependencies:StatusDependencies):Promise<SafeCodexConnectionStatus>{
 const logger=dependencies.logger??console.error;
 let client:StatusClient;
 try{client=await dependencies.clientFactory();}
 catch(error){logFailure(logger,"configuration",error);return safeFailureStatus(error)}

 let capabilities:RunnerCapabilities;
 try{capabilities=await client.capabilities();}
 catch(error){logFailure(logger,"capabilities",error);const issue=statusIssue("capabilities",error);
  return {...safeFailureStatus(error),...(issue?{issue}:{})}}

 const compatibility=evaluateRunnerCompatibility(capabilities);
 let auth:RunnerAuthStatus|undefined,issue:SafeCodexConnectionStatus["issue"];
 try{auth=await client.authStatus();}
 catch(error){logFailure(logger,"auth_status",error);issue=statusIssue("auth_status",error)}
 if(!capabilities.codexAvailable)return{state:"unavailable",label:"Codex App Server unavailable",capabilities,compatibility,auth,...(issue?{issue}:{})};
 if(!capabilities.deviceAuth)return{state:"update-required",label:"Device authentication unavailable",capabilities,compatibility,auth};
 if(!auth)return{state:"unavailable",label:"Runner authentication status unavailable",capabilities,compatibility,...(issue?{issue}:{})};
 return auth.connected?{state:"connected",label:"Connected to ChatGPT",capabilities,compatibility,auth}:{state:"disconnected",label:"Runner ready — ChatGPT not connected",capabilities,compatibility,auth};
}
