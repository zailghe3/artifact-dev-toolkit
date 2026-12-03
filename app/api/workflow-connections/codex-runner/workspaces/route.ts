import {NextResponse} from "next/server";
import {requireApiRepositoryAccess} from "@/lib/auth";
import {noStoreHeaders} from "@/lib/auth-core";
import {runnerOperationalFailure} from "@/lib/codex-runner-actions";
import {CodexRunnerError,type RunnerFailureDetails,type RunnerSandboxDiagnostics} from "@/lib/codex-runner-client";
import {getRuntimeCodexRunnerClient} from "@/lib/workflow-services";

export async function GET(request:Request){
 const auth=await requireApiRepositoryAccess(request);
 if(auth instanceof Response)return auth;
 try{
  const client=await getRuntimeCodexRunnerClient(auth.access.repositoryId),environments=await client.environments(),workspaces=[];
  for(const environment of environments){
   const managedRepository = environment.managedRepository
    ? client.managedRepository(environment.key)
      .then(({owner,repository,baseBranch})=>({owner,repository,baseBranch}))
      .catch(()=>null)
    : undefined;
   let diagnostics=null,workspaceFailure:RunnerFailureDetails|undefined;
   let sandboxDiagnostic:{state:"available";value:RunnerSandboxDiagnostics}|{state:"unsupported"}|{state:"unavailable";failure?:RunnerFailureDetails};
   try{diagnostics=await client.workspaceDiagnostics(environment.key)}
   catch(error){workspaceFailure=error instanceof CodexRunnerError?error.details:{}}
   try{
    const value=await client.sandboxDiagnostics(environment.key);
    sandboxDiagnostic=value===null?{state:"unsupported"}:{state:"available",value};
   }catch(error){sandboxDiagnostic={state:"unavailable",failure:error instanceof CodexRunnerError?error.details:undefined}}
   workspaces.push({environment,diagnostics,sandboxDiagnostic,workspaceFailure,managedRepository:await managedRepository});
  }
  return NextResponse.json({workspaces},{headers:noStoreHeaders});
 }catch(error){return runnerOperationalFailure(error,"The Runner workspace catalogue is unavailable.")}
}
