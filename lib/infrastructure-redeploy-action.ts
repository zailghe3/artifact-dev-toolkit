import {withApiMutationOutcome} from "./api-request.ts";
import {noStoreHeaders} from "./auth-core.ts";
import {browserMutationRejection} from "./request-origin.ts";
import {readBoundedJson} from "./bounded-json.ts";
import type {InfrastructureFreshnessSnapshot} from "./infrastructure-freshness.ts";
import type {RuntimeRedeployResult} from "./adt-runtime-client.ts";

type Target="runtime"|"runner";
type Dependencies={
 authorize:(request:Request)=>Promise<unknown|Response>;
 freshness:()=>Promise<InfrastructureFreshnessSnapshot>;
 redeploy:(target:Target)=>Promise<RuntimeRedeployResult>;
 invalidate:()=>void;
};
const json=(value:unknown,status:number)=>Response.json(value,{status,headers:noStoreHeaders});

export async function handleInfrastructureRedeploy(request:Request,dependencies:Dependencies){
 const rejected=browserMutationRejection(request);if(rejected)return rejected;
 const authorization=await dependencies.authorize(request);
 if(authorization instanceof Response)return withApiMutationOutcome(authorization,"rejected");
 const preflight=(message:string,status:number)=>withApiMutationOutcome(json({state:"rejected",message},status),"rejected");
 let target:Target;
 try{
  const value=await readBoundedJson(request,1024) as Record<string,unknown>;
  if(!value||Array.isArray(value)||Object.keys(value).length!==1||(value.target!=="runtime"&&value.target!=="runner"))throw Error();
  target=value.target;
 }catch{return preflight("Redeploy target is invalid.",400)}
 try{
  const snapshot=await dependencies.freshness(),state=snapshot.components[target].state;
  if(state!=="superseded")return preflight(state==="unknown"?"Update eligibility could not be confirmed.":"This component is not currently superseded.",409);
 }catch{return preflight("Update eligibility could not be confirmed.",503)}
 let result:RuntimeRedeployResult;
 try{result=await dependencies.redeploy(target)}
 catch{return json({state:"ambiguous",message:"Webhook request outcome is uncertain. Check freshness before trying again."},502)}
 if(result.state==="accepted"){
  try{dependencies.invalidate()}catch{console.info(JSON.stringify({event:"redeploy_freshness_invalidation_failed",target}));}
 }
 return json(result,result.state==="accepted"?202:result.state==="unsupported"?501:result.state==="ambiguous"?502:503);
}
