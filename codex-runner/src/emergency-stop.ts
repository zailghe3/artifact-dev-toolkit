import {readRunnerFailureEvidence,type RunnerFailureEvidence} from "./runner-failure-contract.js";
import {mkdir,readFile,rename,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {randomBytes,randomUUID} from "node:crypto";
import {filesystemFailure,SafeError} from "./errors.js";

export interface EmergencyState{emergencyStopped:boolean;stoppedGeneration?:string;updatedAt:string;hardRestart:{attempted:boolean;succeeded:boolean;reason?:"not_configured"|"request_failed";failure?:RunnerFailureEvidence}}
function parseState(value:unknown):EmergencyState{if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("control_state_untrusted");const v=value as Record<string,unknown>,keys=Object.keys(v);if(keys.some(key=>!["emergencyStopped","stoppedGeneration","updatedAt","hardRestart"].includes(key))||!Object.hasOwn(v,"emergencyStopped")||!Object.hasOwn(v,"updatedAt")||!Object.hasOwn(v,"hardRestart")||typeof v.emergencyStopped!=="boolean"||typeof v.updatedAt!=="string"||v.updatedAt.length>40||!Number.isFinite(Date.parse(v.updatedAt)))throw new Error("control_state_untrusted");if(v.stoppedGeneration!==undefined&&(typeof v.stoppedGeneration!=="string"||v.stoppedGeneration.length<1||v.stoppedGeneration.length>256||!/^[A-Za-z0-9._:-]+$/.test(v.stoppedGeneration)))throw new Error("control_state_untrusted");if(!v.emergencyStopped&&v.stoppedGeneration!==undefined)throw new Error("control_state_untrusted");if(!v.hardRestart||typeof v.hardRestart!=="object"||Array.isArray(v.hardRestart))throw new Error("control_state_untrusted");const h=v.hardRestart as Record<string,unknown>;if(Object.keys(h).some(key=>!["attempted","succeeded","reason","failure"].includes(key))||typeof h.attempted!=="boolean"||typeof h.succeeded!=="boolean"||(h.reason!==undefined&&h.reason!=="not_configured"&&h.reason!=="request_failed"))throw new Error("control_state_untrusted");const valid=(!h.attempted&&!h.succeeded&&(h.reason===undefined||h.reason==="not_configured"))||(h.attempted&&h.succeeded&&h.reason===undefined)||(h.attempted&&!h.succeeded&&h.reason==="request_failed");if(!valid)throw new Error("control_state_untrusted");
 const failure=h.failure&&typeof h.failure==="object"&&!Array.isArray(h.failure)?readRunnerFailureEvidence(h.failure as Record<string,unknown>):undefined;
 if(h.failure!==undefined&&(!failure?.failureCause||h.reason!=="request_failed"))throw new Error("control_state_untrusted");
 return {...v,hardRestart:{attempted:h.attempted,succeeded:h.succeeded,reason:h.reason,...(failure?{failure}:{})}} as EmergencyState}
export class EmergencyStopController{
 private state:EmergencyState={emergencyStopped:false,updatedAt:new Date(0).toISOString(),hardRestart:{attempted:false,succeeded:false}};
 private transition=Promise.resolve();
 private constructor(private directory:string,private webhook?:string){}
 static async create(directory:string,webhook?:string){
  const controller=new EmergencyStopController(directory,webhook);
  let raw:string;
  try{
   await mkdir(directory,{recursive:true,mode:0o700});
   raw=await readFile(join(directory,"control.json"),"utf8");
  }catch(error){
   if((error as NodeJS.ErrnoException).code==="ENOENT"&&(error as NodeJS.ErrnoException).syscall==="open")return controller;
   throw new SafeError("control_state_untrusted",503,{
    origin:"runner",failureCause:filesystemFailure(error)??"control_state_read_failed",incidentId:randomUUID(),
   });
  }
  try{
   if(Buffer.byteLength(raw)>4096)throw new Error("control_state_invalid");
   controller.state=parseState(JSON.parse(raw));
  }catch{
   throw new SafeError("control_state_untrusted",503,{origin:"runner",failureCause:"control_state_invalid",incidentId:randomUUID()});
  }
  return controller;
 }
 snapshot(){return structuredClone(this.state)}
 restartPhaseComplete(){return this.state.hardRestart.attempted||this.state.hardRestart.reason==="not_configured"}
 private serialize<T>(operation:()=>Promise<T>){const result=this.transition.then(operation,operation);this.transition=result.then(()=>{},()=>{});return result}
 private async persist(next:EmergencyState){
  const target=join(this.directory,"control.json"),temp=`${target}.${randomBytes(8).toString("hex")}.tmp`;
  try{
   await writeFile(temp,JSON.stringify(next),{mode:0o600,flag:"wx"});
   await rename(temp,target);
  }catch(error){
   throw new SafeError("control_state_write_failed",503,{
    origin:"runner",failureCause:filesystemFailure(error)??"control_state_write_failed",incidentId:randomUUID(),
   });
  }
  this.state=next;
 }
 private async requestExecutorRestart():Promise<EmergencyState["hardRestart"]>{
  if(!this.webhook)return {attempted:false,succeeded:false,reason:"not_configured"};
  const signal=AbortSignal.timeout(10_000);
  const failure=(failureCause:NonNullable<RunnerFailureEvidence["failureCause"]>,upstreamHttpStatus?:number)=>{
   const evidence:RunnerFailureEvidence={failureCause,origin:"runner",...(upstreamHttpStatus!==undefined?{upstreamHttpStatus}:{})};
   console.error(JSON.stringify({event:"runner_executor_restart_unconfirmed",...evidence}));
   return {attempted:true,succeeded:false,reason:"request_failed" as const,failure:evidence};
  };
  try{
   const response=await fetch(new URL(this.webhook),{method:"POST",redirect:"manual",signal});
   void response.body?.cancel().catch(()=>undefined);
   return response.ok?{attempted:true,succeeded:true}:failure("runner_restart_webhook_rejected",response.status);
  }catch{return failure(signal.aborted?"runner_restart_webhook_timeout":"runner_restart_webhook_transport_failed")}
 }
 async latch(generation?:string){return this.serialize(async()=>{const stoppedGeneration=generation??this.state.stoppedGeneration;await this.persist({emergencyStopped:true,...(stoppedGeneration?{stoppedGeneration}:{}),updatedAt:new Date().toISOString(),hardRestart:{attempted:false,succeeded:false}});return this.snapshot()})}
 async recordStoppedGeneration(generation:string){return this.serialize(async()=>{if(!this.state.emergencyStopped||this.state.stoppedGeneration)return this.snapshot();await this.persist({...this.state,stoppedGeneration:generation,updatedAt:new Date().toISOString()});return this.snapshot()})}
 async triggerAutomaticHardRestart(){return this.requestExecutorRestart()}
 async triggerHardRestart(){return this.serialize(async()=>{if(!this.state.emergencyStopped)return this.snapshot();const hardRestart=await this.requestExecutorRestart();await this.persist({...this.state,hardRestart,updatedAt:new Date().toISOString()});return this.snapshot()})}
 async stop(generation:string|undefined,interrupt:()=>Promise<void>){await this.latch(generation);await interrupt().catch(()=>{});return this.triggerHardRestart()}
 async resume(currentGeneration:string|undefined,idle:boolean){
  if(this.state.emergencyStopped&&!this.restartPhaseComplete())throw unsafeResume("control_restart_pending");
  return this.serialize(async()=>{
   if(!this.state.emergencyStopped)return this.snapshot();
   if(!this.restartPhaseComplete())throw unsafeResume("control_restart_pending");
   if(!currentGeneration)throw unsafeResume("executor_status_unavailable");
   if(!idle)throw unsafeResume("executor_not_idle");
   if(currentGeneration===this.state.stoppedGeneration)throw unsafeResume("executor_generation_unchanged");
   await this.persist({emergencyStopped:false,updatedAt:new Date().toISOString(),hardRestart:this.state.hardRestart});
   return this.snapshot();
  });
 }
}

export function unsafeResume(failureCause:NonNullable<RunnerFailureEvidence["failureCause"]>){
 return new SafeError("unsafe_resume",409,{origin:"runner",failureCause});
}
