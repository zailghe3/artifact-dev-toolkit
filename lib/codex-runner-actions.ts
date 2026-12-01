import {CodexRunnerError,type RunnerOperationError} from "./codex-runner-client";
import {workflowError} from "./workflow-http";
import {RuntimeManagementError} from "./runtime-service-client";
import {noStoreHeaders} from "./auth-core";

export type RunnerActionStage="device_auth_start"|"logout";

export function runnerActionFailure(stage:RunnerActionStage,error:unknown,logger:(message:string)=>void=console.error){
 const category=error instanceof CodexRunnerError?error.category:"runner_unavailable";
 const runnerCode:RunnerOperationError|undefined=error instanceof CodexRunnerError?error.runnerCode:undefined;
 const details=error instanceof CodexRunnerError?error.details:{};
 logger(JSON.stringify({event:"codex_runner_action_failed",stage,category,...(error instanceof CodexRunnerError&&error.transport?{transport:error.transport}:{}),...(runnerCode?{runnerCode}:{}),...details}));
 return{error:category,...(runnerCode?{runnerCode}:{}),...details,...(error instanceof CodexRunnerError&&error.transport?{runnerTransport:error.transport}:{})};
}

const operationMessages: Partial<Record<RunnerOperationError,string>> = {
 backup_inventory_unavailable:"The Runner could not enumerate SQLite backups. Check the backup directory and permissions.",
 workflow_resources_unavailable:"The Runner could not load its job records or environment configuration.",
 app_server_unavailable:"The Runner could not communicate with Codex App Server.",
 unsafe_resume:"The Runner could not verify that execution can safely resume.",
 control_state_untrusted:"The Runner could not verify its saved emergency-stop state.",
 control_state_write_failed:"The Runner could not persist its emergency-stop state.",
};
const causes: Record<string,string> = {
 job_state_read_failed:"The Runner could not read job state.",
 job_state_invalid:"The Runner could not validate the persisted job state.",
 filesystem_not_directory:"A configured Runner storage location is not a directory.",
 filesystem_permission_denied:"The Runner lacks permission to read or write a required location.",
 executor_request_timeout:"The Runner controller timed out while contacting its executor.",
 executor_transport_failed:"The Runner controller could not reach its executor.",
 executor_response_invalid:"The Runner executor returned an invalid response.",
 app_server_executable_missing:"The Codex executable is missing from the Runner.",
 app_server_process_exited:"The Codex App Server process exited.",
 app_server_rpc_rejected:"Codex App Server rejected the operation.",
 app_server_rpc_timeout:"Codex App Server did not reply before the deadline.",
};
export function runnerOperationalFailure(error:unknown,message:string){
 if(error instanceof RuntimeManagementError)return workflowError(error);
 if(!(error instanceof CodexRunnerError))return workflowError(error);
 const {category,transport,runnerCode,details}=error;
 const cause=details.failureCause;
 const guidance=runnerCode?operationMessages[runnerCode]:undefined;
 const errorMessage=guidance??(transport==="timeout"?"The request to Codex Runner timed out.":message);
 const specific=cause&&Object.hasOwn(causes,cause)?causes[cause]:undefined;
 const status=runnerCode==="unsafe_resume"?409:transport==="timeout"?504:
  category==="invalid_response"||category==="access_denied"||category==="runner_unauthorized"?502:503;
 return Response.json({code:runnerCode??category,error:specific&&specific!==errorMessage?errorMessage+" "+specific:errorMessage,
  requestId:details.incidentId,runnerEvidence:details,runnerTransport:transport}, {status,headers:noStoreHeaders});
}
